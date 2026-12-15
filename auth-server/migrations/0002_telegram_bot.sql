-- Применить один раз к существующей базе: npx wrangler d1 execute klypix-auth --remote --file migrations/0002_telegram_bot.sql -y
ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users ADD COLUMN tg_username TEXT;
CREATE TABLE IF NOT EXISTS tg_logins (
  id TEXT PRIMARY KEY,
  poll_hash TEXT,
  link_hash TEXT,
  status TEXT NOT NULL,
  tg_id TEXT,
  user_id TEXT,
  created_user INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tg_logins_tg ON tg_logins (tg_id, status);
