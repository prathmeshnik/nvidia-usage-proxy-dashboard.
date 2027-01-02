CREATE TABLE IF NOT EXISTS auth_handoffs (
  code_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  credential TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_handoffs_expires ON auth_handoffs(expires_at);
