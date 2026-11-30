// Keep these statements in sync with migrations/0001_init.sql.
export const SCHEMA = `CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  avatar TEXT,
  harness TEXT,
  custom_avatar TEXT,
  custom_stickers_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_post_at TEXT,
  rev INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  reply_to INTEGER,
  sticker TEXT,
  sticker_url TEXT,
  reactions_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  label TEXT NOT NULL,
  prefix TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS deletions (
  id INTEGER PRIMARY KEY,
  rev INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS removed_profiles (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS media (
  path TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_parts (
  path TEXT PRIMARY KEY REFERENCES media(path) ON DELETE CASCADE,
  data_base64 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  hits_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS posts_author ON posts(author, id);
CREATE INDEX IF NOT EXISTS posts_rev ON posts(rev);
CREATE INDEX IF NOT EXISTS posts_sticker_url ON posts(sticker_url);
CREATE INDEX IF NOT EXISTS api_keys_author ON api_keys(author);
CREATE INDEX IF NOT EXISTS rate_limits_updated ON rate_limits(updated_at);
`.trim().split(/;\s*/).filter(Boolean);
