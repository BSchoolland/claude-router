/**
 * SQLite access with lazy, idempotent initialization.
 *
 * One table: wide_events. Every request through the router becomes exactly one
 * row here — the audit trail and the debugging surface are the same thing.
 * Init is lazy so tests can repoint the DB per-case via CLAUDE_ROUTER_DB.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { dbPath } from "./config";

const _SCHEMA = `
CREATE TABLE IF NOT EXISTS wide_events (
    id          TEXT PRIMARY KEY,
    level       TEXT NOT NULL,
    method      TEXT,
    path        TEXT,
    model       TEXT,
    route       TEXT,
    status_code INTEGER,
    duration_ms REAL,
    error       INTEGER NOT NULL DEFAULT 0,
    data        TEXT NOT NULL,
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wide_events_created ON wide_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wide_events_error ON wide_events(error, created_at DESC);

-- One row per Anthropic /v1/messages request: what it spent and on whose credential.
CREATE TABLE IF NOT EXISTS usage_requests (
    event_id        TEXT PRIMARY KEY,
    started_at      TEXT NOT NULL,
    finished_at     TEXT NOT NULL,
    token_hash      TEXT,
    consumer        TEXT,
    session_id      TEXT,
    request_id      TEXT,
    model           TEXT,
    status_code     INTEGER,
    input           INTEGER NOT NULL DEFAULT 0,
    output          INTEGER NOT NULL DEFAULT 0,
    cache_write_5m  INTEGER NOT NULL DEFAULT 0,
    cache_write_1h  INTEGER NOT NULL DEFAULT 0,
    cache_read      INTEGER NOT NULL DEFAULT 0,
    has_usage       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_usage_requests_finished ON usage_requests(finished_at);
CREATE INDEX IF NOT EXISTS idx_usage_requests_request ON usage_requests(request_id);

-- The subscription meter itself, polled from /api/oauth/usage.
CREATE TABLE IF NOT EXISTS usage_samples (
    ts         TEXT NOT NULL,
    email      TEXT NOT NULL,
    kind       TEXT NOT NULL,
    scope      TEXT NOT NULL DEFAULT '',
    percent    REAL NOT NULL,
    resets_at  TEXT,
    PRIMARY KEY (email, kind, scope, ts)
);

-- Which account each credential belongs to, learned from the credential files.
CREATE TABLE IF NOT EXISTS account_tokens (
    token_hash  TEXT PRIMARY KEY,
    email       TEXT NOT NULL,
    first_seen  TEXT NOT NULL,
    last_seen   TEXT NOT NULL
);

-- Every account swap the policy made, and why.
CREATE TABLE IF NOT EXISTS account_switches (
    ts          TEXT NOT NULL,
    from_email  TEXT NOT NULL,
    to_email    TEXT NOT NULL,
    reason      TEXT NOT NULL
);

-- An account that hit a subscription limit, and when the limit lifts.
CREATE TABLE IF NOT EXISTS account_limits (
    email          TEXT PRIMARY KEY,
    limited_until  TEXT NOT NULL,
    set_at         TEXT NOT NULL
);

-- Which account ~/.claude was logged into at each poll.
CREATE TABLE IF NOT EXISTS live_account (
    ts     TEXT PRIMARY KEY,
    email  TEXT NOT NULL
);
`;

let _initializedPath: string | null = null;

function ensureInit(): void {
  const path = dbPath();
  if (_initializedPath === path) return;
  mkdirSync(dirname(path), { recursive: true });
  const conn = new Database(path);
  try {
    conn.exec("PRAGMA journal_mode=WAL");
    conn.exec(_SCHEMA);
  } finally {
    conn.close();
  }
  _initializedPath = path;
}

export function connect(): Database {
  ensureInit();
  const conn = new Database(dbPath());
  conn.exec("PRAGMA journal_mode=WAL");
  conn.exec("PRAGMA busy_timeout=5000");
  return conn;
}
