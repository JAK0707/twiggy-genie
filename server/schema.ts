/** Plain SQL, safe to run on every boot. Works on Postgres 14+ and on PGlite. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  email         text UNIQUE,
  password_hash text,
  name          text NOT NULL,
  kind          text NOT NULL DEFAULT 'person' CHECK (kind IN ('person','eval')),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS profiles (
  user_id   text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet      text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL DEFAULT '{}',
  city      text NOT NULL,
  address   text NOT NULL,
  lat       float8 NOT NULL,
  lng       float8 NOT NULL,
  budget    int CHECK (budget > 0)
);
-- Only a SHA-256 of each token is stored, so a database leak does not leak sessions.
CREATE TABLE IF NOT EXISTS tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('session','mcp','eval','genie')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL, description text NOT NULL,
  lat float8 NOT NULL, lng float8 NOT NULL, rating float8 NOT NULL, open_hours text NOT NULL,
  is_open boolean NOT NULL, price_band int NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city ON restaurants(city);
CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants(id), name text NOT NULL,
  veg_type text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')), jain_friendly boolean NOT NULL,
  spice_level int NOT NULL, allergens text[] NOT NULL, price int NOT NULL CHECK (price >= 0),
  prep_minutes int NOT NULL, rating float8 NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);

-- One cart per user, from one restaurant at a time.
CREATE TABLE IF NOT EXISTS carts (
  user_id         text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   text REFERENCES restaurants(id),
  avoid_allergens text[] NOT NULL DEFAULT '{}',
  group_code      text UNIQUE
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id    text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id    text NOT NULL REFERENCES dishes(id),
  added_by   text NOT NULL DEFAULT '',
  quantity   int NOT NULL CHECK (quantity > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dish_id, added_by)
);

-- A confirmation is bound to one user and to one exact cart, address and price (cart_hash).
CREATE TABLE IF NOT EXISTS confirmations (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash  text NOT NULL,
  total      int NOT NULL,
  stage      int NOT NULL DEFAULT 1 CHECK (stage IN (1,2)),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
CREATE INDEX IF NOT EXISTS confirmations_user ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id              text PRIMARY KEY,
  user_id         text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   text NOT NULL REFERENCES restaurants(id),
  confirmation_id text NOT NULL UNIQUE REFERENCES confirmations(id),
  status          text NOT NULL,
  total           int NOT NULL,
  address         text NOT NULL,
  prep_minutes    int NOT NULL,
  travel_minutes  int NOT NULL,
  placed_at       timestamptz NOT NULL DEFAULT now(),
  next_status_at  timestamptz
);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_due ON orders(next_status_at) WHERE next_status_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS order_items (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id  text NOT NULL REFERENCES dishes(id),
  added_by text NOT NULL DEFAULT '',
  name text NOT NULL, unit_price int NOT NULL, quantity int NOT NULL,
  PRIMARY KEY (order_id, dish_id, added_by)
);
CREATE TABLE IF NOT EXISTS order_events (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   text NOT NULL,
  at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, status)
);

CREATE TABLE IF NOT EXISTS conversations (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversations_user ON conversations(user_id, updated_at DESC);
`;
