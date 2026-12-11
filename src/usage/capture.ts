/**
 * Pulls token usage out of an Anthropic /v1/messages response as it streams past.
 *
 * Streaming: message_start carries input and cache counts, message_delta carries
 * the final (cumulative) output count and, on newer API versions, restated input
 * counts; later values win. Non-streaming: the JSON body's `usage`.
 */
import { connect } from "../db";

export interface TokenUsage {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

type RawUsage = Record<string, unknown>;

const NON_SSE_CAP_BYTES = 8 * 1024 * 1024;

export class UsageCapture {
  private readonly decoder = new TextDecoder();
  private tail = "";
  private body = "";
  private merged: RawUsage | null = null;
  parseError: string | null = null;

  constructor(private readonly sse: boolean) {}

  push(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    if (!this.sse) {
      if (this.body.length < NON_SSE_CAP_BYTES) this.body += text;
      return;
    }
    const lines = (this.tail + text).split("\n");
    this.tail = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  private line(line: string): void {
    if (!line.startsWith("data:")) return;
    if (!line.includes('"message_start"') && !line.includes('"message_delta"')) return;
    let event: { type?: string; message?: { usage?: RawUsage }; usage?: RawUsage };
    try {
      event = JSON.parse(line.slice(5));
    } catch (exc) {
      this.parseError = `unparseable SSE data line: ${String(exc).slice(0, 120)}`;
      return;
    }
    if (event.type === "message_start" && event.message?.usage) this.merge(event.message.usage);
    else if (event.type === "message_delta" && event.usage) this.merge(event.usage);
  }

  private merge(usage: RawUsage): void {
    this.merged = { ...(this.merged ?? {}), ...usage };
  }

  /** The request's usage, or null when the response carried none. */
  finish(): TokenUsage | null {
    if (this.sse) {
      if (this.tail.length > 0) this.line(this.tail);
    } else if (this.body.length > 0) {
      try {
        const parsed = JSON.parse(this.body) as { usage?: RawUsage };
        if (parsed.usage) this.merge(parsed.usage);
      } catch (exc) {
        this.parseError = `unparseable JSON body: ${String(exc).slice(0, 120)}`;
      }
    }
    if (this.merged === null) return null;
    const u = this.merged;
    const n = (v: unknown): number => (typeof v === "number" ? v : 0);
    const creation = (u.cache_creation ?? null) as RawUsage | null;
    const write = n(u.cache_creation_input_tokens);
    const write1h = creation ? n(creation.ephemeral_1h_input_tokens) : 0;
    return {
      input: n(u.input_tokens),
      output: n(u.output_tokens),
      cacheWrite1h: write1h,
      cacheWrite5m: write - write1h,
      cacheRead: n(u.cache_read_input_tokens),
    };
  }
}

/** The account a credential hash was last seen belonging to, or null if never seen. */
export function emailForToken(tokenHash: string): string | null {
  const conn = connect();
  try {
    const row = conn.query("SELECT email FROM account_tokens WHERE token_hash = ?").get(tokenHash) as { email: string } | null;
    return row?.email ?? null;
  } finally {
    conn.close();
  }
}

export function rememberToken(tokenHash: string, email: string): void {
  const now = new Date().toISOString();
  const conn = connect();
  try {
    conn
      .query(
        "INSERT INTO account_tokens (token_hash, email, first_seen, last_seen) VALUES (?, ?, ?, ?)" +
          " ON CONFLICT(token_hash) DO UPDATE SET last_seen = excluded.last_seen",
      )
      .run(tokenHash, email, now, now);
  } finally {
    conn.close();
  }
}

/** Stable, non-reversible id for the subscription credential a request rode on. */
export function credentialHash(headers: Headers): string | null {
  const auth = headers.get("authorization");
  const token = auth?.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : headers.get("x-api-key");
  if (!token) return null;
  return hashToken(token);
}

export function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex").slice(0, 16);
}
