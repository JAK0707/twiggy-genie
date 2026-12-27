import { randomBytes } from "node:crypto";
import type { Db, Queryable } from "../db.js";
import { config } from "../config.js";
import { AppError } from "../domain/errors.js";
import type { OrderStatus } from "../domain/types.js";
import type { CartService } from "./cart.js";
import { publish } from "./events.js";

interface OrderRow {
  id: string; user_id: string; restaurant_id: string; restaurant_name: string; status: OrderStatus; total: number; address: string;
  prep_minutes: number; travel_minutes: number; placed_at: Date; next_status_at: Date | null;
}

/** Real seconds each stage lasts at SIM_SPEED=1. One menu minute of prep or travel passes in 1.5 s. */
const STAGES: Partial<Record<OrderStatus, { next: OrderStatus; seconds: (o: Pick<OrderRow, "prep_minutes" | "travel_minutes">) => number }>> = {
  PLACED: { next: "ACCEPTED", seconds: () => 20 },
  ACCEPTED: { next: "PREPARING", seconds: () => 25 },
  PREPARING: { next: "OUT_FOR_DELIVERY", seconds: (o) => o.prep_minutes * 1.5 },
  OUT_FOR_DELIVERY: { next: "DELIVERED", seconds: (o) => o.travel_minutes * 1.5 },
};
const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED"];
const SELECT = "SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id";

const dueAt = (o: Pick<OrderRow, "prep_minutes" | "travel_minutes">, status: OrderStatus, from: Date) => {
  const s = STAGES[status];
  return s ? new Date(from.getTime() + Math.max(1, (s.seconds(o) * 1000) / config.simSpeed)) : null;
};

export class OrderService {
  constructor(private db: Db, private carts: CartService) {}

  /**
   * The only code path that creates an order. The confirmation must exist, belong to this user, be
   * unexpired and unused, and describe the cart exactly as it is now. All guardrails run again here,
   * because the profile, prices or opening state may have changed since the preview.
   */
  async place(userId: string, confirmationId: string) {
    const result = await this.db.tx(async (q) => {
      const cart = await this.carts.load(q, userId, true);
      const [c] = await q.query<{ id: string; cart_hash: string; total: number; stage: number; expires_at: Date; used_at: Date | null }>(
        "SELECT * FROM confirmations WHERE id=$1 AND user_id=$2 FOR UPDATE", [confirmationId, userId],
      );
      if (!c) throw new AppError("CONFIRMATION_INVALID", "That confirmation id is not valid. Call preview_order, show the preview, and wait for the user's yes.", 403);
      if (c.used_at) {
        const [o] = await q.query<{ id: string }>("SELECT id FROM orders WHERE confirmation_id=$1", [c.id]);
        throw new AppError("CONFIRMATION_USED", o ? `That confirmation id was already used for order ${o.id}. Nothing new was ordered.` : "That confirmation id was already used. Call preview_order again.", 409, o && { order_id: o.id });
      }
      if (c.expires_at.getTime() <= Date.now()) throw new AppError("CONFIRMATION_EXPIRED", "That confirmation id has expired. Call preview_order again.", 410);
      if (!cart.items.length || c.cart_hash !== this.carts.hashOf(cart))
        throw new AppError("CONFIRMATION_STALE", "The cart, a price or the address changed after the preview. Call preview_order again and show the new preview.", 409);
      this.carts.assertOrderable(cart.profile, cart.restaurant!, cart.items, cart.avoid);

      await q.query("UPDATE confirmations SET used_at=now() WHERE id=$1", [c.id]);
      const view = this.carts.view(cart);
      if (view.total > config.highValueLimit && c.stage === 1) {
        // The first yes is spent. Only this branch creates a stage-2 id, so nothing can skip the second ask.
        return { again: await this.carts.issueConfirmation(q, userId, c.cart_hash, view.total, 2), total: view.total };
      }

      const id = `ord_${randomBytes(6).toString("hex")}`;
      const prep = Math.max(...cart.items.map((i) => i.prep_minutes));
      const travel = view.eta_minutes! - prep;
      const now = new Date();
      await q.query(
        `INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,status,total,address,prep_minutes,travel_minutes,placed_at,next_status_at)
         VALUES ($1,$2,$3,$4,'PLACED',$5,$6,$7,$8,$9,$10)`,
        [id, userId, cart.restaurant!.id, c.id, view.total, view.delivery_address, prep, travel, now, dueAt({ prep_minutes: prep, travel_minutes: travel }, "PLACED", now)],
      );
      for (const i of cart.items)
        await q.query("INSERT INTO order_items (order_id,dish_id,added_by,name,unit_price,quantity) VALUES ($1,$2,$3,$4,$5,$6)", [id, i.id, i.added_by, i.name, i.price, i.quantity]);
      await q.query("INSERT INTO order_events (order_id,status,at) VALUES ($1,'PLACED',$2)", [id, now]);
      await this.carts.reset(q, userId);
      return { orderId: id };
    });

    if ("again" in result) {
      throw new AppError("SECOND_CONFIRMATION_REQUIRED",
        `No order was placed. ₹${result.total} is over ₹${config.highValueLimit}, so ask the user a second time and state the total. After a new yes, call place_order with confirmation_id "${result.again!.confirmation_id}".`,
        409, { ...result.again, total: result.total });
    }
    publish(userId, { type: "cart" });
    const order = await this.get(userId, result.orderId);
    publish(userId, { type: "order", order });
    return order;
  }

  private async toView(o: OrderRow) {
    const items = await this.db.query<{ dish_id: string; name: string; unit_price: number; quantity: number }>(
      "SELECT dish_id,name,unit_price,quantity FROM order_items WHERE order_id=$1 ORDER BY dish_id", [o.id]);
    const events = await this.db.query<{ status: OrderStatus; at: Date }>("SELECT status, at FROM order_events WHERE order_id=$1 ORDER BY at, array_position(ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED'], status)", [o.id]);
    return {
      order_id: o.id, status: o.status, restaurant: { restaurant_id: o.restaurant_id, name: o.restaurant_name }, items, total: o.total, currency: "INR",
      delivery_address: o.address, eta_minutes: o.prep_minutes + o.travel_minutes, placed_at: o.placed_at.toISOString(),
      can_cancel: CANCELLABLE.includes(o.status), timeline: events.map((e) => ({ status: e.status, at: e.at.toISOString() })),
    };
  }

  async get(userId: string, orderId?: string) {
    await this.advanceDue();
    const [o] = orderId
      ? await this.db.query<OrderRow>(`${SELECT} WHERE o.user_id=$1 AND o.id=$2`, [userId, orderId.trim()])
      : await this.db.query<OrderRow>(`${SELECT} WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT 1`, [userId]);
    if (!o) throw new AppError("ORDER_NOT_FOUND", orderId ? `You have no order "${orderId}".` : "You have no orders yet.", 404);
    return this.toView(o);
  }

  async list(userId: string, limit = 10) {
    const rows = await this.db.query<OrderRow>(`${SELECT} WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT $2`, [userId, limit]);
    return Promise.all(rows.map((o) => this.toView(o)));
  }

  async cancel(userId: string, orderId: string) {
    await this.advanceDue();
    await this.db.tx(async (q) => {
      const [o] = await q.query<OrderRow>("SELECT * FROM orders WHERE id=$1 AND user_id=$2 FOR UPDATE", [orderId.trim(), userId]);
      if (!o) throw new AppError("ORDER_NOT_FOUND", `You have no order "${orderId}".`, 404);
      if (o.status === "CANCELLED") throw new AppError("ALREADY_CANCELLED", "That order is already cancelled.", 409);
      if (!CANCELLABLE.includes(o.status)) throw new AppError("TOO_LATE_TO_CANCEL", `The order is already ${o.status.replace(/_/g, " ").toLowerCase()}, so it can't be cancelled.`, 409);
      await this.setStatus(q, o, "CANCELLED", new Date());
    });
    const order = await this.get(userId, orderId);
    publish(userId, { type: "order", order });
    return order;
  }

  private async setStatus(q: Queryable, o: OrderRow, status: OrderStatus, at: Date) {
    await q.query("UPDATE orders SET status=$2, next_status_at=$3 WHERE id=$1", [o.id, status, dueAt(o, status, at)]);
    await q.query("INSERT INTO order_events (order_id,status,at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [o.id, status, at]);
  }

  /**
   * The simulator. Due times live in the database, so a restart or a sleeping free-tier host loses
   * nothing: the next tick or the next read catches up, one stage at a time.
   */
  async advanceDue(): Promise<number> {
    let moved = 0;
    for (;;) {
      const [due] = await this.db.query<{ id: string }>("SELECT id FROM orders WHERE next_status_at <= $1 ORDER BY next_status_at LIMIT 1", [new Date()]);
      if (!due) return moved;
      const userId = await this.db.tx(async (q) => {
        const [o] = await q.query<OrderRow>("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [due.id]);
        if (!o?.next_status_at || o.next_status_at.getTime() > Date.now()) return null;
        await this.setStatus(q, o, STAGES[o.status]!.next, o.next_status_at);
        return o.user_id;
      });
      if (!userId) continue;
      moved++;
      const [o] = await this.db.query<OrderRow>(`${SELECT} WHERE o.id=$1`, [due.id]);
      publish(userId, { type: "order", order: await this.toView(o!) });
    }
  }

  startSimulator(everyMs = 1000): () => void {
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      await this.advanceDue().catch((e) => console.error("simulator:", e.message));
      busy = false;
    }, everyMs);
    return () => clearInterval(timer);
  }

  /** Preference memory: what this user orders most, computed from their own orders. */
  async usuals(userId: string, limit = 3) {
    return this.db.query<{ dish_id: string; name: string; restaurant_id: string; restaurant_name: string; times: number; usual_quantity: number }>(
      `SELECT i.dish_id, i.name, o.restaurant_id, r.name AS restaurant_name, count(DISTINCT o.id)::int AS times,
              (mode() WITHIN GROUP (ORDER BY i.quantity))::int AS usual_quantity
       FROM order_items i JOIN orders o ON o.id=i.order_id JOIN restaurants r ON r.id=o.restaurant_id
       WHERE o.user_id=$1 AND o.status <> 'CANCELLED' AND i.added_by=''
       GROUP BY 1,2,3,4 ORDER BY times DESC, max(o.placed_at) DESC LIMIT $2`,
      [userId, limit],
    );
  }
}
