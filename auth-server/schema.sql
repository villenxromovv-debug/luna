-- D1 (бесплатно): пользователи, коды из писем, счётчики.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  google_sub TEXT UNIQUE,
  tg_id TEXT UNIQUE,
  name TEXT,
  phone TEXT,
  tg_username TEXT,
  created_at INTEGER NOT NULL,
  last_login INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS email_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS counters (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
-- Вход через бота Telegram: одноразовые заявки (5 минут на подтверждение, 10 минут на обмен).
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
