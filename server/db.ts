import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { SCHEMA } from "./schema.js";
import type { Dish, Restaurant } from "./domain/types.js";

export interface Queryable {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

async function openPostgres(url: string): Promise<Db> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on("error", (e) => console.error("postgres pool error:", e.message));
  return {
    query: async (sql, params) => (await pool.query(sql, params as any[])).rows as any,
    exec: async (sql) => void (await pool.query(sql)),
    close: () => pool.end(),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({ query: async (sql, params) => (await client.query(sql, params as any[])).rows as any });
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

async function openPglite(dir: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (!dir.startsWith("memory://")) await mkdir(path.dirname(dir), { recursive: true });
  const lite = await PGlite.create(dir);
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
    exec: async (sql) => void (await lite.exec(sql)),
    close: () => lite.close(),
    tx: (fn) => lite.transaction((t) => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any })) as any,
  };
}

export async function openDb(opts: { url?: string; dir?: string } = {}): Promise<Db> {
  const url = opts.url ?? config.databaseUrl;
  const db = url ? await openPostgres(url) : await openPglite(opts.dir ?? config.pgliteDir);
  await db.exec(SCHEMA);
  await seedCatalogue(db);
  return db;
}

/** Idempotent. Dataset ids are kept as they are, because the brief's tests address them directly. */
export async function seedCatalogue(db: Db, force = false): Promise<void> {
  const [row] = await db.query<{ r: number; d: number }>(
    "SELECT (SELECT count(*) FROM restaurants)::int AS r, (SELECT count(*) FROM dishes)::int AS d",
  );
  const load = async <T>(f: string) => JSON.parse(await readFile(path.join(config.dataDir, f), "utf8")) as T[];
  const restaurants = await load<Restaurant>("restaurants.json");
  const dishes = await load<Dish>("dishes.json");
  if (!force && row!.r === restaurants.length && row!.d === dishes.length) return;

  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band)
       SELECT id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band
       FROM jsonb_to_recordset($1::jsonb) AS x(id text,name text,city text,cuisine text,description text,lat float8,lng float8,rating float8,open_hours text,is_open boolean,price_band int)
       ON CONFLICT (id) DO UPDATE SET name=excluded.name, city=excluded.city, cuisine=excluded.cuisine, description=excluded.description,
         lat=excluded.lat, lng=excluded.lng, rating=excluded.rating, open_hours=excluded.open_hours, is_open=excluded.is_open, price_band=excluded.price_band`,
      [JSON.stringify(restaurants)],
    );
    await q.query(
      `INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
       SELECT id,restaurant_id,name,veg_type,jain_friendly,spice_level,ARRAY(SELECT jsonb_array_elements_text(allergens)),price,prep_minutes,rating
       FROM jsonb_to_recordset($1::jsonb) AS x(id text,restaurant_id text,name text,veg_type text,jain_friendly boolean,spice_level int,allergens jsonb,price int,prep_minutes int,rating float8)
       ON CONFLICT (id) DO UPDATE SET restaurant_id=excluded.restaurant_id, name=excluded.name, veg_type=excluded.veg_type, jain_friendly=excluded.jain_friendly,
         spice_level=excluded.spice_level, allergens=excluded.allergens, price=excluded.price, prep_minutes=excluded.prep_minutes, rating=excluded.rating`,
      [JSON.stringify(dishes)],
    );
  });
}
