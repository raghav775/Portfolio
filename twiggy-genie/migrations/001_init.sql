-- Twiggy Genie: initial schema. Money is stored in whole paise to avoid rounding drift.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  name text NOT NULL,
  password_hash text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  is_eval boolean NOT NULL DEFAULT false,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE user_profiles (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  city text NOT NULL,
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL DEFAULT '{}',
  budget_paise int NOT NULL CHECK (budget_paise > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_preferences (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  cuisines text[] NOT NULL DEFAULT '{}',
  spice_level int CHECK (spice_level BETWEEN 0 AND 5),
  remember_orders boolean NOT NULL DEFAULT true
);

CREATE TABLE addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  label text NOT NULL DEFAULT 'Home',
  line text NOT NULL,
  city text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX addresses_user ON addresses (user_id);
CREATE UNIQUE INDEX addresses_one_default ON addresses (user_id) WHERE is_default;

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash bytea NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('web','api','eval')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE restaurants (
  id text PRIMARY KEY,
  name text NOT NULL,
  city text NOT NULL,
  area text,
  rating numeric(2,1),
  is_open boolean NOT NULL DEFAULT true,
  lat double precision,
  lng double precision,
  distance_km numeric(6,2),
  delivery_fee_paise int CHECK (delivery_fee_paise >= 0),
  description text,                                  -- UNTRUSTED third-party text
  description_flagged boolean NOT NULL DEFAULT false, -- looks like a prompt injection
  source jsonb NOT NULL                              -- the original record, unmodified
);
CREATE INDEX restaurants_city ON restaurants (city, is_open);
CREATE INDEX restaurants_name_trgm ON restaurants USING gin (lower(name) gin_trgm_ops);

CREATE TABLE restaurant_hours (
  restaurant_id text NOT NULL REFERENCES restaurants ON DELETE CASCADE,
  weekday int NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  opens time NOT NULL,
  closes time NOT NULL,                              -- closes <= opens means past midnight
  PRIMARY KEY (restaurant_id, weekday, opens)
);

CREATE TABLE restaurant_categories (
  restaurant_id text NOT NULL REFERENCES restaurants ON DELETE CASCADE,
  category text NOT NULL,
  PRIMARY KEY (restaurant_id, category)
);
CREATE INDEX restaurant_categories_cat ON restaurant_categories (category);

CREATE TABLE dishes (
  id text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  description_flagged boolean NOT NULL DEFAULT false,
  category text,
  cuisine text,
  price_paise int NOT NULL CHECK (price_paise > 0),
  diet text NOT NULL CHECK (diet IN ('veg','egg','nonveg','unknown')),
  jain_ok boolean,
  spice_level int CHECK (spice_level BETWEEN 0 AND 5),
  prep_minutes int NOT NULL CHECK (prep_minutes >= 0),
  rating numeric(2,1),
  is_available boolean NOT NULL DEFAULT true,
  allergens_known boolean NOT NULL,
  search_text text NOT NULL,                         -- name/cuisine/category/ingredients only
  source jsonb NOT NULL
);
CREATE INDEX dishes_restaurant ON dishes (restaurant_id, is_available, price_paise);
CREATE INDEX dishes_search_trgm ON dishes USING gin (search_text gin_trgm_ops);

CREATE TABLE dish_ingredients (
  dish_id text NOT NULL REFERENCES dishes ON DELETE CASCADE,
  ingredient text NOT NULL,
  PRIMARY KEY (dish_id, ingredient)
);
CREATE TABLE dish_allergens (
  dish_id text NOT NULL REFERENCES dishes ON DELETE CASCADE,
  allergen text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('declared','inferred')),
  PRIMARY KEY (dish_id, allergen)
);
CREATE INDEX dish_allergens_allergen ON dish_allergens (allergen, dish_id);

CREATE TABLE carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users ON DELETE CASCADE,
  version int NOT NULL DEFAULT 1,
  address_id uuid REFERENCES addresses ON DELETE SET NULL,
  constraints jsonb NOT NULL DEFAULT '{}',           -- per-order limits, tighten-only
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE cart_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id uuid NOT NULL REFERENCES carts ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes ON DELETE CASCADE,
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  customization text NOT NULL DEFAULT '',
  added_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cart_id, dish_id, customization)
);

CREATE TABLE order_confirmations (
  id_hash bytea PRIMARY KEY,                         -- sha256 of the id; the id itself is never stored
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  cart_id uuid NOT NULL REFERENCES carts ON DELETE CASCADE,
  cart_version int NOT NULL,
  address_id uuid NOT NULL,
  fingerprint text NOT NULL,                         -- sha256 over items, prices, fees, total, address
  total_paise int NOT NULL,
  high_value boolean NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX order_confirmations_user ON order_confirmations (user_id, created_at DESC);

CREATE TABLE orders (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE RESTRICT,
  restaurant_id text NOT NULL REFERENCES restaurants ON DELETE RESTRICT,
  confirmation_hash bytea NOT NULL UNIQUE REFERENCES order_confirmations (id_hash) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  subtotal_paise int NOT NULL,
  delivery_fee_paise int NOT NULL,
  service_fee_paise int NOT NULL,
  total_paise int NOT NULL,
  eta_minutes int NOT NULL,
  prep_minutes int NOT NULL,
  travel_minutes int NOT NULL,
  address jsonb NOT NULL,
  validation jsonb NOT NULL,
  placed_at timestamptz NOT NULL,
  status_since timestamptz NOT NULL,
  next_transition_at timestamptz,
  CHECK (total_paise = subtotal_paise + delivery_fee_paise + service_fee_paise)
);
CREATE INDEX orders_user ON orders (user_id, placed_at DESC);
CREATE INDEX orders_due ON orders (next_transition_at) WHERE next_transition_at IS NOT NULL;

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id text NOT NULL REFERENCES orders ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes ON DELETE RESTRICT,
  dish_name text NOT NULL,
  unit_price_paise int NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  customization text NOT NULL DEFAULT '',
  dish_snapshot jsonb NOT NULL
);
CREATE INDEX order_items_order ON order_items (order_id);

CREATE TABLE order_status_history (
  order_id text NOT NULL REFERENCES orders ON DELETE CASCADE,
  seq int NOT NULL,
  status text NOT NULL,
  at timestamptz NOT NULL,
  actor text NOT NULL CHECK (actor IN ('customer','simulator')),
  PRIMARY KEY (order_id, seq),
  UNIQUE (order_id, status)
);

CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'New conversation',
  state jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user ON conversations (user_id, updated_at DESC);

CREATE TABLE conversation_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_messages_conv ON conversation_messages (conversation_id, id);

CREATE TABLE tool_call_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  tool text NOT NULL,
  arguments jsonb NOT NULL,                          -- confirmation ids are redacted
  ok boolean NOT NULL,
  error_code text,
  duration_ms int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tool_call_logs_user ON tool_call_logs (user_id, id);

CREATE TABLE eval_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  engine text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  summary jsonb
);
CREATE TABLE eval_results (
  run_id uuid NOT NULL REFERENCES eval_runs ON DELETE CASCADE,
  intent_id text NOT NULL,
  passed boolean NOT NULL,
  detail jsonb NOT NULL,
  PRIMARY KEY (run_id, intent_id)
);
