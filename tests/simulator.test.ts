import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { config } from "../server/config.js";
import { createServices } from "../server/services/index.js";
import { subscribe } from "../server/services/events.js";
import { OrderService } from "../server/services/orders.js";
import { start } from "../server/start.js";
import type { Db } from "../server/db.js";
import { startTestApp, type App } from "./helpers.js";

const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const speed = config.simSpeed;
afterEach(() => void (config.simSpeed = speed));

/** Counts every query and transaction on a database, from now until `stop()`. */
function countQueries(db: Db) {
  const { query, tx } = db;
  const seen: string[] = [];
  db.query = ((sql: string, params?: unknown[]) => (seen.push(sql), query.call(db, sql, params))) as Db["query"];
  db.tx = ((fn: any) => (seen.push("tx"), tx.call(db, fn))) as Db["tx"];
  return { seen, stop: () => Object.assign(db, { query, tx }) };
}

/** A user with one placed order of D0001, made through the services: no reads of the order afterwards. */
async function placeOrder(services: ReturnType<typeof createServices>) {
  const { userId } = await services.auth.createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru" } as any);
  await services.carts.add(userId, { dish_id: "D0001", quantity: 1 } as any);
  const { confirmation_id } = await services.carts.preview(userId);
  const order = await services.orders.place(userId, confirmation_id);
  return { userId, orderId: order.order_id as string };
}

/** Every order update pushed to this user, with the time it arrived. */
function watch(userId: string) {
  const got: { status: string; timeline: { status: string; at: string }[]; received: number }[] = [];
  const off = subscribe(userId, (e) => e.type === "order" && got.push({ ...(e.order as any), received: Date.now() }));
  const until = async (status: string, ms: number) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) if (got.some((g) => g.status === status)) return;
    throw new Error(`no ${status} within ${ms} ms; got ${got.map((g) => g.status).join(", ")}`);
  };
  return { got, off, until };
}

describe("order simulator", () => {
  let app: App;
  beforeAll(async () => (app = await startTestApp()));
  afterAll(async () => app.stop());

  it("makes no queries while no order is active, and the health check doesn't touch the database", async () => {
    await sleep(100); // the check at startup
    const count = countQueries(app.services.db);
    try {
      await sleep(1500);
      expect((await fetch(`${app.url}/api/health`)).status).toBe(200);
      expect(count.seen).toEqual([]);
      const db = await fetch(`${app.url}/api/health/db`);
      expect(await db.json()).toEqual({ ok: true, db: true });
      expect(count.seen).toEqual(["SELECT 1"]);
    } finally {
      count.stop();
    }
  });

  it("runs every stage on time, pushed live, without any read", async () => {
    config.simSpeed = 100; // an order takes about a second
    const { userId, orderId } = await placeOrder(app.services);
    const w = watch(userId);
    try {
      await w.until("DELIVERED", 5000);
      expect(w.got.map((g) => g.status)).toEqual(STAGES.slice(1));
      const delivered = w.got.at(-1)!;
      expect(delivered.timeline.map((e) => e.status)).toEqual(STAGES);
      // Each update arrives when its stage is due (the timeline holds the due times), not up to a poll later.
      for (const g of w.got) {
        const due = Date.parse(g.timeline.find((e) => e.status === g.status)!.at);
        expect(g.received - due).toBeGreaterThanOrEqual(-5);
        expect(g.received - due).toBeLessThan(250);
      }
      expect((await app.services.orders.get(userId, orderId)).status).toBe("DELIVERED");
    } finally {
      w.off();
    }
    // Done: the timer is gone, so the database is left alone again.
    const count = countQueries(app.services.db);
    try {
      await sleep(600);
      expect(count.seen).toEqual([]);
    } finally {
      count.stop();
    }
  });

  it("stops the timer when the only active order is cancelled", async () => {
    const { userId, orderId } = await placeOrder(app.services);
    await app.services.orders.cancel(userId, orderId);
    await sleep(100);
    const count = countQueries(app.services.db);
    try {
      await sleep(1000);
      expect(count.seen).toEqual([]);
    } finally {
      count.stop();
    }
  });

  it("retries a failed check, so an order never gets stuck", async () => {
    config.simSpeed = 100;
    const { userId } = await placeOrder(app.services);
    const w = watch(userId);
    // A second simulator over a database whose first three queries fail, as during a short outage.
    let failures = 3;
    const flaky: Db = { ...app.services.db, query: (sql, params) => (failures-- > 0 ? Promise.reject(new Error("connection lost")) : app.services.db.query(sql, params)) };
    const stop = new OrderService(flaky, app.services.carts).startSimulator({ retryMs: 100 });
    try {
      await w.until("DELIVERED", 5000);
      expect(failures).toBeLessThan(0);
    } finally {
      stop();
      w.off();
    }
  });
});

describe("after a restart", () => {
  let dir: string;
  beforeAll(async () => (dir = await mkdtemp(path.join(tmpdir(), "twiggy-sim-"))));
  afterAll(async () => rm(dir, { recursive: true, force: true }));
  const boot = () => start({ port: 0, dbUrl: process.env.TEST_DATABASE_URL ?? "", pgliteDir: path.join(dir, "db") });

  it("catches up overdue stages at startup and runs the rest on time", async () => {
    config.simSpeed = 100;
    const first = await boot();
    const { userId, orderId } = await placeOrder(first.services);
    await first.stop(); // the host goes to sleep with the order just placed
    await sleep(600); // ACCEPTED and PREPARING fall due while nothing runs

    const w = watch(userId);
    const second = await boot();
    try {
      await w.until("DELIVERED", 5000);
      expect(w.got.map((g) => g.status)).toEqual(STAGES.slice(1));
      const order = await second.services.orders.get(userId, orderId);
      expect(order.timeline.map((e: any) => e.status)).toEqual(STAGES);
    } finally {
      w.off();
      await second.stop();
    }
  });
});
