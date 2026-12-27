import { randomBytes } from "node:crypto";
import type { Db } from "../db.js";
import { AppError } from "../domain/errors.js";
import type { AuthService } from "./auth.js";
import type { CartService } from "./cart.js";
import type { CatalogService } from "./catalog.js";

/**
 * Group orders. The host shares a link; guests add dishes to the host's cart without an account.
 * Guests go through the same cart.add() as everyone else, so the host's guardrails apply to them,
 * and only the host can preview or pay. Any guest change makes an earlier confirmation stale.
 */
export class GroupService {
  constructor(private db: Db, private auth: AuthService, private carts: CartService, private catalog: CatalogService) {}

  async open(userId: string) {
    const cart = await this.carts.get(userId);
    if (!cart.restaurant) throw new AppError("CART_EMPTY", "Add a first dish, so your friends know which restaurant it is.");
    const code = cart.group_code ?? randomBytes(12).toString("base64url");
    await this.db.query("UPDATE carts SET group_code=$2 WHERE user_id=$1", [userId, code]);
    return { code };
  }

  private async host(code: string) {
    const [row] = await this.db.query<{ user_id: string }>("SELECT user_id FROM carts WHERE group_code=$1", [code]);
    if (!row) throw new AppError("GROUP_CLOSED", "This group order has been placed or closed.", 404);
    return row.user_id;
  }

  async view(code: string) {
    const hostId = await this.host(code);
    const [profile, cart] = await Promise.all([this.auth.profile(hostId), this.carts.get(hostId)]);
    if (!cart.restaurant) throw new AppError("GROUP_CLOSED", "This group order has been placed or closed.", 404);
    const menu = await this.catalog.menu(profile, cart.restaurant.restaurant_id, { only_allowed: true });
    return {
      host: profile.name.split(" ")[0],
      restaurant: cart.restaurant,
      items: cart.items.map((i) => ({ name: i.name, quantity: i.quantity, line_total: i.line_total, added_by: i.added_by })),
      total: cart.total,
      menu: menu.dishes.map((d) => ({ dish_id: d.dish_id, name: d.name, price: d.price, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens })),
    };
  }

  async add(code: string, input: { guest: string; dish_id: string; quantity: number }) {
    const hostId = await this.host(code);
    const cart = await this.carts.get(hostId);
    if (cart.items.length >= 40) throw new AppError("GROUP_FULL", "This group order has reached its item limit.");
    const menu = await this.view(code);
    if (!menu.menu.some((d) => d.dish_id === input.dish_id)) throw new AppError("NOT_ON_GROUP_MENU", "That dish isn't on this group's menu.", 422);
    await this.carts.add(hostId, { dish_id: input.dish_id, quantity: input.quantity, added_by: input.guest });
    return this.view(code);
  }
}
