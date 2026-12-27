import { createHash, randomBytes } from "node:crypto";
import type { Db, Queryable } from "../db.js";
import { config } from "../config.js";
import { canonicalAllergens, unverifiable } from "../domain/allergens.js";
import { AppError } from "../domain/errors.js";
import { distanceKm, travelMinutes } from "../domain/geo.js";
import { checkDish } from "../domain/guardrails.js";
import type { Dish, Profile, Restaurant } from "../domain/types.js";
import { publish } from "./events.js";

export interface AddInput {
  dish_id: string;
  quantity?: number;
  mode?: "add" | "set";
  replace_dish_id?: string;
  replace_cart?: boolean;
  avoid_allergens?: string[];
  added_by?: string;
}

interface CartRow { restaurant_id: string | null; avoid_allergens: string[]; group_code: string | null }
type ItemRow = Dish & { quantity: number; added_by: string };

export interface LoadedCart {
  restaurant: Restaurant | null;
  avoid: string[];
  groupCode: string | null;
  items: ItemRow[];
}

const PROFILE_SQL = "SELECT p.*, u.name FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=$1";

export class CartService {
  constructor(private db: Db) {}

  /** `lock` takes the cart row lock, which serialises every write and order for one user. */
  async load(q: Queryable, userId: string, lock = false): Promise<LoadedCart & { profile: Profile }> {
    const [cart] = await q.query<CartRow>(`SELECT * FROM carts WHERE user_id=$1 ${lock ? "FOR UPDATE" : ""}`, [userId]);
    const [profile] = await q.query<Profile>(PROFILE_SQL, [userId]);
    if (!cart || !profile) throw new AppError("NO_PROFILE", "User not found.", 404);
    const [restaurant] = cart.restaurant_id ? await q.query<Restaurant>("SELECT * FROM restaurants WHERE id=$1", [cart.restaurant_id]) : [];
    const items = await q.query<ItemRow>(
      "SELECT d.*, c.quantity, c.added_by FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=$1 ORDER BY c.created_at, d.id", [userId],
    );
    return { profile, restaurant: restaurant ?? null, avoid: cart.avoid_allergens, groupCode: cart.group_code, items };
  }

  view(c: LoadedCart & { profile: Profile }) {
    const total = c.items.reduce((s, i) => s + i.price * i.quantity, 0);
    const travel = c.restaurant ? travelMinutes(distanceKm(c.restaurant, c.profile)) : 0;
    const prep = Math.max(0, ...c.items.map((i) => i.prep_minutes));
    return {
      restaurant: c.restaurant && c.items.length ? { restaurant_id: c.restaurant.id, name: c.restaurant.name, is_open: c.restaurant.is_open } : null,
      items: c.items.map((i) => ({
        dish_id: i.id, name: i.name, veg_type: i.veg_type, spice_level: i.spice_level, allergens: i.allergens,
        quantity: i.quantity, unit_price: i.price, line_total: i.price * i.quantity, added_by: i.added_by || null,
      })),
      item_count: c.items.reduce((s, i) => s + i.quantity, 0),
      total,
      currency: "INR",
      eta_minutes: c.items.length ? prep + travel : null,
      budget: c.profile.budget,
      over_budget: c.profile.budget != null && total > c.profile.budget,
      avoid_allergens: [...new Set([...c.profile.allergens, ...c.avoid])],
      delivery_address: `${c.profile.address}, ${c.profile.city}`,
      group_code: c.groupCode,
    };
  }

  async get(userId: string) {
    return this.view(await this.load(this.db, userId));
  }

  async add(userId: string, input: AddInput) {
    const mode = input.mode ?? "add";
    const quantity = input.quantity ?? 1;
    const addedBy = input.added_by ?? "";
    const view = await this.db.tx(async (q) => {
      const cart = await this.load(q, userId, true);
      const dishId = input.dish_id.trim().toUpperCase();
      const [dish] = await q.query<Dish>("SELECT * FROM dishes WHERE id=$1", [dishId]);
      if (!dish) throw new AppError("DISH_NOT_FOUND", `There is no dish with id "${input.dish_id}".`, 404);

      if (quantity === 0) {
        if (mode !== "set") throw new AppError("BAD_QUANTITY", 'To remove a dish, pass mode "set" with quantity 0.');
        await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [userId, dishId]);
      } else {
        const [restaurant] = await q.query<Restaurant>("SELECT * FROM restaurants WHERE id=$1", [dish.restaurant_id]);
        const avoid = [...new Set([...cart.avoid, ...canonicalAllergens(input.avoid_allergens ?? [])])];
        this.assertOrderable(cart.profile, restaurant!, [dish], avoid);

        const replaceId = input.replace_dish_id?.trim().toUpperCase();
        if (replaceId && !cart.items.some((i) => i.id === replaceId)) throw new AppError("DISH_NOT_IN_CART", `${replaceId} is not in the cart.`);
        const staying = cart.items.filter((i) => i.id !== replaceId);
        if (staying.length && cart.restaurant && cart.restaurant.id !== dish.restaurant_id) {
          if (!input.replace_cart)
            throw new AppError("DIFFERENT_RESTAURANT",
              `The cart holds dishes from ${cart.restaurant.name}, and one order can only come from one restaurant. Ask the user, then pass replace_cart: true to start again with ${restaurant!.name}.`, 409);
          await q.query("DELETE FROM cart_items WHERE user_id=$1", [userId]);
        } else if (replaceId) await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [userId, replaceId]);

        const same = cart.items.filter((i) => i.id === dishId);
        // "set" describes the whole line, so it also absorbs portions that group members added.
        if (mode === "set") await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [userId, dishId]);
        const next = mode === "set" ? quantity : same.reduce((s, i) => s + i.quantity, 0) + quantity;
        if (next > config.maxQuantity) throw new AppError("QUANTITY_LIMIT", `At most ${config.maxQuantity} of one dish per order.`);
        await q.query(
          `INSERT INTO cart_items (user_id,dish_id,added_by,quantity) VALUES ($1,$2,$3,$4)
           ON CONFLICT (user_id,dish_id,added_by) DO UPDATE SET quantity = cart_items.quantity + excluded.quantity`,
          [userId, dishId, addedBy, quantity],
        );
        await q.query("UPDATE carts SET restaurant_id=$2, avoid_allergens=$3 WHERE user_id=$1", [userId, dish.restaurant_id, avoid]);
      }
      return this.view(await this.load(q, userId));
    });
    publish(userId, { type: "cart" });
    return view;
  }

  async clear(userId: string) {
    await this.db.tx((q) => this.reset(q, userId));
    publish(userId, { type: "cart" });
    return this.get(userId);
  }

  async reset(q: Queryable, userId: string) {
    await q.query("DELETE FROM cart_items WHERE user_id=$1", [userId]);
    await q.query("UPDATE carts SET restaurant_id=NULL, avoid_allergens='{}', group_code=NULL WHERE user_id=$1", [userId]);
  }

  /** The gate in front of every cart write, preview and order. Reads live rows, never what a caller claims. */
  assertOrderable(profile: Profile, restaurant: Restaurant, dishes: Dish[], avoid: string[]) {
    for (const d of dishes) {
      const [v] = checkDish(d, profile, avoid);
      if (v) throw new AppError(v.code, `${d.name} can't be ordered: it ${v.code === "DIET_BLOCKED" ? "is " : ""}${v.reason}. This check can't be overridden. Offer a different dish.`, 422, { dish_id: d.id });
    }
    if (!restaurant.is_open) throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is closed and can't take orders.`, 409);
    if (restaurant.city !== profile.city)
      throw new AppError("OUT_OF_DELIVERY_AREA", `${restaurant.name} is in ${restaurant.city}, but the delivery address is in ${profile.city}.`, 422);
  }

  private hash(c: LoadedCart & { profile: Profile }) {
    const basis = [c.restaurant?.id, c.items.map((i) => [i.id, i.added_by, i.quantity, i.price]), c.profile.address, c.profile.city, c.profile.lat, c.profile.lng];
    return createHash("sha256").update(JSON.stringify(basis)).digest("hex");
  }

  async issueConfirmation(q: Queryable, userId: string, cartHash: string, total: number, stage: 1 | 2) {
    const id = `cnf_${randomBytes(18).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + config.confirmationTtlMs);
    await q.query("INSERT INTO confirmations (id,user_id,cart_hash,total,stage,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [id, userId, cartHash, total, stage, expiresAt]);
    return { confirmation_id: id, expires_at: expiresAt.toISOString() };
  }

  async preview(userId: string, limits: { max_total?: number; max_eta_minutes?: number } = {}) {
    return this.db.tx(async (q) => {
      const cart = await this.load(q, userId, true);
      if (!cart.items.length || !cart.restaurant) throw new AppError("CART_EMPTY", "The cart is empty. Add a dish first.");
      this.assertOrderable(cart.profile, cart.restaurant, cart.items, cart.avoid);
      const view = this.view(cart);
      if (limits.max_total != null && view.total > limits.max_total)
        throw new AppError("OVER_LIMIT", `The total is ₹${view.total}, over the user's limit of ₹${limits.max_total}. Change the cart, or ask the user to raise the limit.`, 422);
      if (limits.max_eta_minutes != null && view.eta_minutes! > limits.max_eta_minutes)
        throw new AppError("TOO_SLOW", `Delivery takes about ${view.eta_minutes} minutes, longer than the ${limits.max_eta_minutes} the user asked for.`, 422);

      const highValue = view.total > config.highValueLimit;
      const warnings: string[] = [];
      if (highValue) warnings.push(`This is over ₹${config.highValueLimit}, so the user has to confirm twice.`);
      if (view.over_budget) warnings.push(`This is ₹${view.total - view.budget!} over the user's usual budget of ₹${view.budget}. Tell them.`);
      const blind = unverifiable(view.avoid_allergens);
      if (blind.length) warnings.push(`Restaurants don't declare ${blind.join(", ")}, so this could not be verified.`);
      return {
        ...(await this.issueConfirmation(q, userId, this.hash(cart), view.total, 1)),
        cart: view,
        total: view.total,
        requires_second_confirmation: highValue,
        warnings,
        next_step: "Show this to the user. Call place_order only after they reply yes.",
      };
    });
  }

  /** Used by OrderService inside its transaction. */
  hashOf = (c: LoadedCart & { profile: Profile }) => this.hash(c);
}
