-- Telltale schema.
--
-- One file, applied once:
--   npx wrangler d1 execute telltale --remote --file=./schema.sql
--
-- Every statement is CREATE ... IF NOT EXISTS, so re-running is safe and it
-- doubles as the migration path for an existing install.

-- ---------------------------------------------------------------- devices

CREATE TABLE IF NOT EXISTS devices (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  public_key     TEXT NOT NULL,          -- base64url Ed25519, 32 raw bytes
  icon           TEXT NOT NULL DEFAULT 'laptop_mac',
  platform       TEXT NOT NULL DEFAULT 'macos',
  hidden         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_seen_at   INTEGER,
  last_state     TEXT,
  last_online_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_pubkey ON devices(public_key);

-- ---------------------------------------------------------------- history

-- State excursions. A row is written only when the state actually changes.
-- status: online | away | offline
-- started_at / ended_at are epoch milliseconds; ended_at IS NULL = ongoing.
CREATE TABLE IF NOT EXISTS segments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id  TEXT NOT NULL,
  status     TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_segments_device_time ON segments(device_id, started_at);
CREATE INDEX IF NOT EXISTS idx_segments_open ON segments(device_id, ended_at);

-- ---------------------------------------------------------------- metrics

-- Append-only samples. Archived to R2 and pruned from D1 after 30 days.
CREATE TABLE IF NOT EXISTS metrics (
  device_id           TEXT NOT NULL,
  ts                  INTEGER NOT NULL,
  cpu_pct             REAL,
  mem_pct             REAL,
  disk_pct            REAL,
  net_rx_bps          INTEGER,
  net_tx_bps          INTEGER,
  uptime_sec          INTEGER,
  cpu_cores           INTEGER,
  mem_used_bytes      INTEGER,
  mem_total_bytes     INTEGER,
  disk_used_bytes     INTEGER,
  disk_total_bytes    INTEGER,
  net_rx_total_bytes  INTEGER,
  net_tx_total_bytes  INTEGER,
  PRIMARY KEY (device_id, ts)
);

CREATE INDEX IF NOT EXISTS idx_metrics_time ON metrics(device_id, ts);

-- Foreground-app time, aggregated on the client into per-day totals.
CREATE TABLE IF NOT EXISTS app_usage (
  device_id  TEXT NOT NULL,
  day        TEXT NOT NULL,             -- YYYY-MM-DD in the server timezone
  app_name   TEXT NOT NULL,
  bundle_id  TEXT,
  seconds    INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, day, app_name)
);

CREATE INDEX IF NOT EXISTS idx_app_usage_day ON app_usage(day);

-- Timeline entries shown in the live feed.
CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  ts        INTEGER NOT NULL,
  kind      TEXT NOT NULL,              -- state | app | battery | manual | boot
  detail    TEXT,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_device_ts ON events(device_id, ts);

-- ---------------------------------------------------------------- telemetry

-- Latest reported state per device, one row each. The newest metrics sample is
-- mirrored here so readers never scan the append-only `metrics` table.
CREATE TABLE IF NOT EXISTS telemetry (
  device_id            TEXT PRIMARY KEY,
  battery              INTEGER,
  charging             INTEGER,
  status_text          TEXT,
  in_use               INTEGER NOT NULL DEFAULT 0,
  app_name             TEXT,
  ctx_media            TEXT,
  ctx_site             TEXT,
  ctx_terminal         TEXT,
  ctx_at               INTEGER,
  cpu_pct              REAL,
  mem_pct              REAL,
  disk_pct             REAL,
  net_rx_bps           INTEGER,
  net_tx_bps           INTEGER,
  uptime_sec           INTEGER,
  cpu_cores            INTEGER,
  mem_used_bytes       INTEGER,
  mem_total_bytes      INTEGER,
  disk_used_bytes      INTEGER,
  disk_total_bytes     INTEGER,
  net_rx_total_bytes   INTEGER,
  net_tx_total_bytes   INTEGER,
  metrics_at           INTEGER,
  -- Health signals, written by a dedicated UPDATE (see upsertHealth).
  load1                REAL,
  load5                REAL,
  load15               REAL,
  mem_pressure         TEXT,
  swap_used_bytes      INTEGER,
  swap_total_bytes     INTEGER,
  thermal              TEXT,
  low_power            INTEGER,
  disk_read_bps        INTEGER,
  disk_write_bps       INTEGER,
  wifi_rssi            INTEGER,
  health_at            INTEGER,
  updated_at           INTEGER NOT NULL,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
);

-- Manual override: the client can pin a status and a free-text note.
CREATE TABLE IF NOT EXISTS manual_status (
  device_id  TEXT PRIMARY KEY,
  state      TEXT NOT NULL,             -- online | away | offline
  text       TEXT,
  expires_at INTEGER,                   -- NULL = until cleared
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------- auth

CREATE TABLE IF NOT EXISTS admin (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  username      TEXT NOT NULL,
  password_hash TEXT NOT NULL,          -- pbkdf2$iterations$salt_b64$hash_b64
  created_at    INTEGER NOT NULL
);

-- Opaque session tokens; only a SHA-256 of the token is stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

-- One-time pairing codes so a new Mac can enrol.
CREATE TABLE IF NOT EXISTS pair_codes (
  code       TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

-- ---------------------------------------------------------------- notifications

CREATE TABLE IF NOT EXISTS notify_targets (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,             -- bark | telegram | webhook
  config     TEXT NOT NULL,             -- JSON: {deviceKey} / {token,chatId} / {url,secret}
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notify_rules (
  key        TEXT PRIMARY KEY,          -- device_online | device_offline | low_battery | page_visit
  enabled    INTEGER NOT NULL DEFAULT 0,
  threshold  INTEGER,                   -- e.g. battery percent
  updated_at INTEGER NOT NULL
);
