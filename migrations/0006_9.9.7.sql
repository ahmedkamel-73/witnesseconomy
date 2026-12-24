-- 9.9.7 — السوق (the products marketplace)
-- Additive: applies to a database that already holds the economy data.

-- 9.9.7 — السوق: the products marketplace. Prices are MSC only; the platform
-- holds the escrow and nothing else. Staking is a membership gate, not a hold.
CREATE TABLE IF NOT EXISTS market_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL,
  price_msc REAL NOT NULL CHECK(price_msc > 0),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0),
  sold INTEGER NOT NULL DEFAULT 0 CHECK(sold >= 0),
  delivery TEXT NOT NULL DEFAULT 'shipping',
  city TEXT,
  image_key TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME,
  FOREIGN KEY(seller_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_market_products_status ON market_products(status, category);
CREATE INDEX IF NOT EXISTS idx_market_products_seller ON market_products(seller_id);

CREATE TABLE IF NOT EXISTS market_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  buyer_id INTEGER NOT NULL,
  seller_id INTEGER NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0),
  unit_price REAL NOT NULL CHECK(unit_price > 0),
  amount REAL NOT NULL CHECK(amount > 0),
  escrow_amount REAL NOT NULL DEFAULT 0 CHECK(escrow_amount >= 0),
  status TEXT NOT NULL DEFAULT 'held',
  delivered_at DATETIME,
  release_at DATETIME,
  released_at DATETIME,
  release_reason TEXT,
  release_tx TEXT,
  disputed_at DATETIME,
  idempotency_key TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME,
  FOREIGN KEY(product_id) REFERENCES market_products(id),
  FOREIGN KEY(buyer_id) REFERENCES users(id),
  FOREIGN KEY(seller_id) REFERENCES users(id),
  UNIQUE(buyer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_market_orders_status ON market_orders(status, release_at);
CREATE INDEX IF NOT EXISTS idx_market_orders_buyer ON market_orders(buyer_id);
CREATE INDEX IF NOT EXISTS idx_market_orders_seller ON market_orders(seller_id);

CREATE TABLE IF NOT EXISTS market_disputes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE,
  creator_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT,
  resolved_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(order_id) REFERENCES market_orders(id),
  FOREIGN KEY(creator_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS market_dispute_votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispute_id INTEGER NOT NULL,
  witness_id INTEGER NOT NULL,
  vote TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(dispute_id, witness_id)
);
CREATE TABLE IF NOT EXISTS market_dispute_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispute_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
