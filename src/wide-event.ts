/**
 * The wide event — one structured record per proxied request.
 *
 * Instead of scattering log lines, a single event accumulates everything known
 * about one request (route decision, upstream, stream statistics, errors) and
 * is persisted whole when the response finishes — including mid-stream deaths,
 * which are exactly the failures a streaming proxy must not lose.
 *
 * The fixed cross-cutting tiers (routing, stream, error) are typed; `business`
 * stays an open record for genuinely one-off context. Events are passed
 * explicitly — a proxy has one obvious owner per request, so there's no need
 * for ambient AsyncLocalStorage.
 */
import { connect } from "./db";
import type { TokenUsage } from "./usage/capture";

export type EventLevel = "info" | "warn" | "error";

const _LEVEL_RANK: Record<EventLevel, number> = { info: 0, warn: 1, error: 2 };

export type Route = "anthropic" | "codex-proxy" | "zai" | "router";

export interface Routing {
  model: string | null;
  route: Route;
  upstream: string | null;
  /** Why this route was chosen — makes a surprising routing decision self-explaining. */
  reason: string;
}

export interface StreamStats {
  requestBytes: number;
  responseBytes: number;
  /** SSE events forwarded; 0 for non-streaming responses. */
  sseEvents: number;
  /** Time to first upstream body byte — separates "slow model" from "dead upstream". */
  firstByteMs: number | null;
  clientDisconnected: boolean;
}

export interface ErrorInfo {
  code: string;
  message: string;
  /** First bytes of a non-2xx upstream body — the actual "why" from the other side. */
  upstreamBody?: string;
}

/** Present only on Anthropic /v1/messages requests; persisted to usage_requests. */
export interface UsageRecord {
  tokenHash: string | null;
  consumer: string | null;
  requestId: string | null;
  tokens: TokenUsage | null;
}

export class WideEvent {
  readonly id: string;
  readonly createdAt: string;
  private readonly _start: number;

  level: EventLevel = "info";
  hasError = false;
  method: string | null = null;
  path: string | null = null;
  statusCode: number | null = null;
  durationMs: number | null = null;
  /** Claude Code stamps every request with its session id — the join key back to a session. */
  sessionId: string | null = null;

  routing: Routing | null = null;
  stream: StreamStats = {
    requestBytes: 0,
    responseBytes: 0,
    sseEvents: 0,
    firstByteMs: null,
    clientDisconnected: false,
  };
  error: ErrorInfo | null = null;
  business: Record<string, unknown> = {};
  usage: UsageRecord | null = null;

  constructor() {
    this.id = crypto.randomUUID().replaceAll("-", "");
    this.createdAt = new Date().toISOString();
    this._start = performance.now();
  }

  elapsedMs(): number {
    return round(performance.now() - this._start, 3);
  }

  escalate(level: EventLevel): this {
    if (_LEVEL_RANK[level] > _LEVEL_RANK[this.level]) {
      this.level = level;
      if (level === "warn" || level === "error") this.hasError = true;
    }
    return this;
  }

  setError(code: string, message: string, upstreamBody?: string): this {
    this.escalate("error");
    this.error = upstreamBody === undefined ? { code, message } : { code, message, upstreamBody };
    return this;
  }

  setBusiness(key: string, value: unknown): this {
    this.business[key] = value;
    return this;
  }

  finalize(): this {
    if (this.durationMs === null) this.durationMs = this.elapsedMs();
    return this;
  }

  toData(): Record<string, unknown> {
    const data: Record<string, unknown> = { stream: this.stream };
    if (this.routing !== null) data.routing = this.routing;
    if (this.sessionId !== null) data.sessionId = this.sessionId;
    if (this.error !== null) data.error = this.error;
    if (Object.keys(this.business).length > 0) data.business = this.business;
    if (this.usage !== null) data.usage = this.usage;
    return data;
  }

  /** One compact human line per request on stdout; the DB row holds the rest. */
  logLine(): string {
    const route = this.routing?.route ?? "?";
    const model = this.routing?.model ?? "-";
    const status = this.statusCode ?? "?";
    const ms = this.durationMs === null ? "?" : `${Math.round(this.durationMs)}ms`;
    const kb = `${Math.round(this.stream.responseBytes / 1024)}KB`;
    const sse = this.stream.sseEvents > 0 ? ` sse=${this.stream.sseEvents}` : "";
    const cut = this.stream.clientDisconnected ? " CLIENT-DISCONNECTED" : "";
    const err = this.error !== null ? ` ERROR=${this.error.code}: ${this.error.message}` : "";
    return `${this.method} ${this.path} model=${model} -> ${route} ${status} ${ms} ${kb}${sse}${cut}${err}`;
  }

  private persistUsage(conn: ReturnType<typeof connect>, u: UsageRecord): void {
    const t = u.tokens;
    conn
      .query(
        "INSERT INTO usage_requests (event_id, started_at, finished_at, token_hash, consumer," +
          " session_id, request_id, model, status_code, input, output, cache_write_5m," +
          " cache_write_1h, cache_read, has_usage)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        this.id,
        this.createdAt,
        new Date().toISOString(),
        u.tokenHash,
        u.consumer,
        this.sessionId,
        u.requestId,
        this.routing?.model ?? null,
        this.statusCode,
        t?.input ?? 0,
        t?.output ?? 0,
        t?.cacheWrite5m ?? 0,
        t?.cacheWrite1h ?? 0,
        t?.cacheRead ?? 0,
        t === null ? 0 : 1,
      );
  }

  persist(): void {
    this.finalize();
    const conn = connect();
    try {
      conn
        .query(
          "INSERT INTO wide_events (id, level, method, path, model, route," +
            " status_code, duration_ms, error, data, created_at)" +
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          this.id,
          this.level,
          this.method,
          this.path,
          this.routing?.model ?? null,
          this.routing?.route ?? null,
          this.statusCode,
          this.durationMs,
          this.hasError ? 1 : 0,
          JSON.stringify(this.toData()),
          this.createdAt,
        );
      if (this.usage !== null) this.persistUsage(conn, this.usage);
    } finally {
      conn.close();
    }
    const line = this.logLine();
    if (this.level === "error") console.error(line);
    else if (this.level === "warn") console.warn(line);
    else console.log(line);
  }
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
