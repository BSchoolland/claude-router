/**
 * Inspect wide events from the terminal.
 *
 *   bun run events            # last 20 requests, one line each
 *   bun run events -n 50      # last 50
 *   bun run events --errors   # only failed requests
 *   bun run events --id <id>  # full JSON for one event
 */
import { connect } from "./db";

interface Row {
  id: string;
  level: string;
  method: string | null;
  path: string | null;
  model: string | null;
  route: string | null;
  status_code: number | null;
  duration_ms: number | null;
  error: number;
  data: string;
  created_at: string;
}

function parseArgs(argv: string[]): { limit: number; errorsOnly: boolean; id: string | null } {
  let limit = 20;
  let errorsOnly = false;
  let id: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-n") {
      const next = argv[++i];
      if (next === undefined || Number.isNaN(Number.parseInt(next, 10))) {
        throw new Error("-n requires an integer");
      }
      limit = Number.parseInt(next, 10);
    } else if (arg === "--errors") {
      errorsOnly = true;
    } else if (arg === "--id") {
      id = argv[++i] ?? null;
      if (id === null) throw new Error("--id requires an event id");
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { limit, errorsOnly, id };
}

const { limit, errorsOnly, id } = parseArgs(process.argv.slice(2));
const conn = connect();

try {
  if (id !== null) {
    const rows = conn
      .query("SELECT * FROM wide_events WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2")
      .all(`${id}%`) as Row[];
    const row = rows[0];
    if (row === undefined) {
      console.error(`no event with id ${id}`);
      process.exit(1);
    }
    if (rows.length > 1) {
      console.error(`note: id prefix "${id}" is ambiguous, showing the newest match`);
    }
    console.log(JSON.stringify({ ...row, data: JSON.parse(row.data) }, null, 2));
  } else {
    const rows = conn
      .query(
        "SELECT * FROM wide_events" +
          (errorsOnly ? " WHERE error = 1" : "") +
          " ORDER BY created_at DESC LIMIT ?",
      )
      .all(limit) as Row[];
    for (const row of rows.reverse()) {
      const data = JSON.parse(row.data) as {
        error?: { code: string; message: string };
        routing?: { reason?: string };
      };
      const ms = row.duration_ms === null ? "?" : `${Math.round(row.duration_ms)}ms`;
      const err = data.error ? `  ERROR=${data.error.code}: ${data.error.message}` : "";
      console.log(
        `${row.created_at}  ${row.level.padEnd(5)} ${row.method ?? "?"} ${row.path ?? "?"}` +
          `  model=${row.model ?? "-"} -> ${row.route ?? "?"} ${row.status_code ?? "?"} ${ms}` +
          `  [${row.id.slice(0, 8)}]${err}`,
      );
    }
    if (rows.length === 0) console.log("no events");
  }
} finally {
  conn.close();
}
