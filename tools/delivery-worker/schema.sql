-- Cloudflare D1 database "oswald-orders" (private). One row per paid order.
CREATE TABLE IF NOT EXISTS orders (
  session_id     TEXT PRIMARY KEY,          -- Stripe Checkout Session
  payment_intent TEXT,
  token          TEXT NOT NULL UNIQUE,      -- secret part of the buyer's download page address
  code           TEXT NOT NULL UNIQUE,      -- LHO-XXXX-XXXX, for the online half of the game
  email          TEXT NOT NULL,
  name           TEXT NOT NULL DEFAULT '',
  paperback      INTEGER NOT NULL DEFAULT 0,
  gift           INTEGER NOT NULL DEFAULT 0, -- 1 = the buyer got a gift link; token is the short one in it
  address        TEXT NOT NULL DEFAULT '',  -- mailing address, one line per row, paperback orders only
  amount         INTEGER NOT NULL,          -- cents
  livemode       INTEGER NOT NULL,          -- 0 = Stripe test order
  created_at     TEXT NOT NULL,
  downloads      INTEGER NOT NULL DEFAULT 0,
  first_used_at  TEXT,                      -- first time the code was used in the game
  expires_at     TEXT,                      -- one year after that
  refunded_at    TEXT,
  emailed_at     TEXT,
  notified_at    TEXT
);
CREATE INDEX IF NOT EXISTS orders_payment_intent ON orders (payment_intent);

-- Accepted answers for oswaldsdiary.com/answer. The rows are private: never commit them here.
CREATE TABLE IF NOT EXISTS answers (
  answer TEXT PRIMARY KEY,          -- upper case, letters and digits only, e.g. DONE12
  card   INTEGER NOT NULL,          -- a card can have more than one row; 0 = a diary page, not a numbered card
  reply  TEXT NOT NULL DEFAULT '',  -- Jack's reply; empty = "That's it. Card N is done."
  video  TEXT NOT NULL DEFAULT ''   -- Vimeo or YouTube address the answer page plays under the reply, if any
);

-- Request counts per network address per hour.
CREATE TABLE IF NOT EXISTS hits (key TEXT PRIMARY KEY, n INTEGER NOT NULL);
