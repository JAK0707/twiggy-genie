import type { Db } from "../db.js";
import { AuthService } from "./auth.js";
import { CartService } from "./cart.js";
import { CatalogService } from "./catalog.js";
import { GroupService } from "./group.js";
import { OrderService } from "./orders.js";

export function createServices(db: Db) {
  const auth = new AuthService(db);
  const catalog = new CatalogService(db);
  const carts = new CartService(db);
  const orders = new OrderService(db, carts);
  const groups = new GroupService(db, auth, carts, catalog);
  return { db, auth, catalog, carts, orders, groups };
}
export type Services = ReturnType<typeof createServices>;
