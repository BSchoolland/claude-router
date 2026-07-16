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
