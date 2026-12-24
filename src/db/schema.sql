-- Witness Economy v9.9.0 - canonical schema
-- Valid for SQLite and Cloudflare D1. No expressions inside UNIQUE constraints.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','witness','superadmin')),
  is_superadmin INTEGER NOT NULL DEFAULT 0,
  balance REAL NOT NULL DEFAULT 0 CHECK(balance >= 0),
  kyc_level INTEGER NOT NULL DEFAULT 0,
  reputation INTEGER NOT NULL DEFAULT 100,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  telegram_id INTEGER,
  telegram_username TEXT,
  telegram_linked_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_login DATETIME,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until DATETIME,
  is_active INTEGER NOT NULL DEFAULT 1,
  signup_reward_paid REAL NOT NULL DEFAULT 0,
  signup_reward_held INTEGER NOT NULL DEFAULT 0,
  device_id TEXT,
  wallet_address TEXT,
  suspended_reason TEXT,
  suspended_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wallet_address ON users(wallet_address) WHERE wallet_address IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram ON users(telegram_id) WHERE telegram_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  email TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  verified_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, email)
);

CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at DATETIME NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- System (counter) accounts. The ledger is double entry: every transaction
-- sums to zero across users and these accounts.
CREATE TABLE IF NOT EXISTS system_accounts (
  code TEXT PRIMARY KEY,
  balance REAL NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO system_accounts (code, balance) VALUES
  ('mint', 0), ('burn', 0), ('escrow', 0), ('stake_pool', 0), ('dev_pool', 0),
  ('platform_treasury', 0), ('rewards_pool', 0), ('witnesses_pool', 0),
  ('reserve_pool', 0), ('witness_hold', 0);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  actor_id INTEGER,
  ref_type TEXT,
  ref_id INTEGER,
  note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_tx_kind ON transactions(kind);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL,
  user_id INTEGER,
  account TEXT NOT NULL,
  delta REAL NOT NULL,
  balance_after REAL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ledger_tx ON ledger_entries(tx_id);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger_entries(user_id);

CREATE TABLE IF NOT EXISTS p2p_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('buy','sell')),
  amount REAL NOT NULL CHECK(amount > 0),
  remaining REAL NOT NULL CHECK(remaining >= 0),
  price REAL NOT NULL CHECK(price > 0),
  payment_method TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','cancelled')),
  held_amount REAL NOT NULL DEFAULT 0 CHECK(held_amount >= 0),
  idempotency_key TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id),
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_offers_user ON p2p_offers(user_id);
CREATE INDEX IF NOT EXISTS idx_offers_status ON p2p_offers(status, side);

CREATE TABLE IF NOT EXISTS p2p_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id INTEGER NOT NULL,
  buyer_id INTEGER NOT NULL,
  seller_id INTEGER NOT NULL,
  amount REAL NOT NULL CHECK(amount > 0),
  total REAL NOT NULL CHECK(total > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','completed','cancelled','disputed')),
  escrow_amount REAL NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME,
  FOREIGN KEY(offer_id) REFERENCES p2p_offers(id),
  FOREIGN KEY(buyer_id) REFERENCES users(id),
  FOREIGN KEY(seller_id) REFERENCES users(id),
  UNIQUE(buyer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON p2p_orders(status);

CREATE TABLE IF NOT EXISTS disputes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE,
  creator_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','rejected')),
  resolution TEXT,
  resolved_by INTEGER,
  resolved_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(order_id) REFERENCES p2p_orders(id),
  FOREIGN KEY(creator_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS dispute_votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispute_id INTEGER NOT NULL,
  witness_id INTEGER NOT NULL,
  vote TEXT NOT NULL CHECK(vote IN ('buyer','seller')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(dispute_id) REFERENCES disputes(id) ON DELETE CASCADE,
  FOREIGN KEY(witness_id) REFERENCES users(id),
  UNIQUE(dispute_id, witness_id)
);

CREATE TABLE IF NOT EXISTS dispute_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispute_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(dispute_id) REFERENCES disputes(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_dispute_messages ON dispute_messages(dispute_id);

CREATE TABLE IF NOT EXISTS error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL DEFAULT 'error',
  message TEXT NOT NULL,
  stack TEXT,
  path TEXT,
  method TEXT,
  status INTEGER,
  user_id INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_error_logs_created ON error_logs(created_at);

CREATE TABLE IF NOT EXISTS witnesses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1,
  reputation INTEGER NOT NULL DEFAULT 100,
  total_cases INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS stakes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  amount REAL NOT NULL CHECK(amount > 0),
  period TEXT NOT NULL CHECK(period IN ('7d','30d','90d')),
  unlock_at DATETIME NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed')),
  reward REAL NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  unstaked_at DATETIME,
  FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_stakes_user ON stakes(user_id, status);

CREATE TABLE IF NOT EXISTS daily_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  claim_day TEXT NOT NULL,
  amount REAL NOT NULL,
  claimed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  ip TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id),
  UNIQUE(user_id, claim_day)
);

CREATE TABLE IF NOT EXISTS kyc_level1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  phone TEXT NOT NULL,
  phone_hmac TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  reward_claimed INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  verified_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS kyc_level2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  id_number TEXT,
  full_name TEXT,
  dob TEXT,
  address TEXT,
  document_type TEXT,
  document_url TEXT,
  document_front TEXT,
  document_back TEXT,
  video_url TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  witness_id INTEGER,
  reviewed_at DATETIME,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS kyc_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  file_name TEXT NOT NULL UNIQUE,
  iv TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  symbol TEXT NOT NULL UNIQUE,
  total_supply REAL NOT NULL CHECK(total_supply >= 1),
  description TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(creator_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS token_balances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token_id INTEGER NOT NULL,
  balance REAL NOT NULL DEFAULT 0 CHECK(balance >= 0),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(token_id) REFERENCES tokens(id) ON DELETE CASCADE,
  UNIQUE(user_id, token_id)
);

CREATE TABLE IF NOT EXISTS token_stats (
  token_id INTEGER PRIMARY KEY,
  holders INTEGER NOT NULL DEFAULT 0,
  total_supply REAL,
  volume_24h REAL NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS burns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  amount REAL NOT NULL CHECK(amount > 0),
  type TEXT NOT NULL,
  description TEXT,
  tx_id TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_burns_user ON burns(user_id);
CREATE INDEX IF NOT EXISTS idx_burns_type ON burns(type);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  action TEXT NOT NULL,
  ip TEXT,
  details TEXT,
  severity TEXT NOT NULL DEFAULT 'info',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS admin_totp_secrets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  secret TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  backup_codes TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT,
  message TEXT,
  type TEXT NOT NULL DEFAULT 'info',
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS dev_pool (
  id INTEGER PRIMARY KEY,
  balance REAL NOT NULL DEFAULT 0,
  total_withdrawn REAL NOT NULL DEFAULT 0,
  last_withdraw_at DATETIME,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO dev_pool (id, balance) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS ad_networks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO ad_networks (name, active) VALUES
  ('A-ADS',0), ('Monetag',0), ('Adsterra',0), ('PropellerAds',0), ('Custom',0);

-- --- 9.9.3: witness model ------------------------------------------------
-- An operation is held the moment it is created (money leaves the payer and
-- sits in escrow), and it only settles when three witnesses attest it.
CREATE TABLE IF NOT EXISTS transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  from_id INTEGER NOT NULL,
  to_id INTEGER NOT NULL,
  amount REAL NOT NULL CHECK(amount > 0),
  gas_fee REAL NOT NULL DEFAULT 0.001,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','attested','reversed','expired')),
  valid_votes INTEGER NOT NULL DEFAULT 0,
  invalid_votes INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  decided_at DATETIME,
  FOREIGN KEY(from_id) REFERENCES users(id),
  FOREIGN KEY(to_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_transfers_from ON transfers(from_id);
CREATE INDEX IF NOT EXISTS idx_transfers_to ON transfers(to_id);

CREATE TABLE IF NOT EXISTS attestations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_id INTEGER NOT NULL,
  witness_id INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('valid','invalid')),
  counted INTEGER NOT NULL DEFAULT 1,
  agrees INTEGER,
  reward REAL NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(transfer_id) REFERENCES transfers(id) ON DELETE CASCADE,
  FOREIGN KEY(witness_id) REFERENCES users(id),
  UNIQUE(transfer_id, witness_id)
);
CREATE INDEX IF NOT EXISTS idx_attestations_transfer ON attestations(transfer_id);
CREATE INDEX IF NOT EXISTS idx_attestations_witness ON attestations(witness_id);

CREATE TABLE IF NOT EXISTS witness_daily (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  witness_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  attestations INTEGER NOT NULL DEFAULT 0,
  UNIQUE(witness_id, day)
);

CREATE TABLE IF NOT EXISTS witness_holds (
  user_id INTEGER PRIMARY KEY,
  amount REAL NOT NULL DEFAULT 0,
  strikes INTEGER NOT NULL DEFAULT 0,
  frozen_until DATETIME,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS witness_penalties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  witness_id INTEGER NOT NULL,
  transfer_id INTEGER,
  strike INTEGER NOT NULL,
  amount REAL NOT NULL,
  reason TEXT,
  tx_id TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(witness_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_witness_penalties_witness ON witness_penalties(witness_id);

-- Small key/value store for economy parameters (the reward-halving reference).
CREATE TABLE IF NOT EXISTS economy_params (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Phone numbers are stored encrypted; uniqueness and lookup use the blind index.
-- (kyc_level1.phone_hmac is added by the 9.9.4 migration on an existing database.)

-- Identity attestations: three witnesses judge a KYC submission.
CREATE TABLE IF NOT EXISTS kyc_attestations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  witness_id INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('valid','invalid')),
  agrees INTEGER,
  reward REAL NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, witness_id)
);
-- One row per account seen on a device fingerprint.
CREATE TABLE IF NOT EXISTS device_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(device_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_device_accounts ON device_accounts(device_id);
-- Automatic anti-abuse actions, each one visible and reversible from the panel.
CREATE TABLE IF NOT EXISTS auto_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  kind TEXT NOT NULL,
  reason TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  released_at DATETIME,
  released_by INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_phone_hmac ON kyc_level1(phone_hmac) WHERE phone_hmac IS NOT NULL;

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
