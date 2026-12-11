/**
 * Dual-wield: a limit 429 on the primary swaps the ~/.claude login to the fallback
 * and the request is retried on it. Everything runs on temp files; the real
 * ~/.claude is never named.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";

const root = mkdtempSync(join(tmpdir(), "claude-router-accounts-"));
process.env.CLAUDE_ROUTER_DB = join(root, "router.db");
process.env.CLAUDE_ROUTER_ACCOUNTS = join(root, "accounts.json");
process.env.CLAUDE_ROUTER_ANTHROPIC_UPSTREAM = "http://127.0.0.1:9"; // any stray profile lookup fails here, never at Anthropic

const ALT = "alt@example.com";
const ULTRA = "ultra@example.com";
const live = { credentials: join(root, "live/.credentials.json"), profile: join(root, "live/.claude.json") };
const parks = { alt: join(root, "parks/alt"), ultra: join(root, "parks/ultra") };

const creds = (token: string, expiresIn = 3_600_000): string =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: `r-${token}`, expiresAt: Date.now() + expiresIn } });

function reset(): void {
  for (const d of [join(root, "live"), parks.alt, parks.ultra]) mkdirSync(d, { recursive: true });
  writeFileSync(process.env.CLAUDE_ROUTER_ACCOUNTS as string, JSON.stringify({
    live,
    accounts: [
      { name: "alt", email: ALT, park: parks.alt, role: "primary" },
      { name: "ultra", email: ULTRA, park: parks.ultra, role: "fallback" },
    ],
  }));
  writeFileSync(live.credentials, creds("tok-alt"));
  writeFileSync(live.profile, JSON.stringify({ numStartups: 7, oauthAccount: { emailAddress: ALT } }));
  writeFileSync(join(parks.ultra, "credentials.json"), creds("tok-ultra"));
  writeFileSync(join(parks.ultra, "oauthAccount.json"), JSON.stringify({ emailAddress: ULTRA }));
  const db = new Database(process.env.CLAUDE_ROUTER_DB as string);
  db.exec("DELETE FROM account_switches; DELETE FROM account_limits; DELETE FROM account_tokens; DELETE FROM usage_samples");
  db.close();
}

const { connect } = await import("../db");
connect().close();
const { forward } = await import("../forward");
const { WideEvent } = await import("../wide-event");
const { hashToken } = await import("../usage/capture");
const { policyTick } = await import("../usage/policy");

const seen: string[] = [];
const upstream = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const auth = req.headers.get("authorization") ?? "";
    seen.push(auth);
    if (auth === "Bearer tok-alt" || auth === "Bearer tok-unknown") {
      return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), {
        status: 429,
        headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "1900000000" },
      });
    }
    if (auth === "Bearer tok-other-429") {
      return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "per-minute" } }), { status: 429 });
    }
    return Response.json({ ok: true, usage: { input_tokens: 1, output_tokens: 2 } });
  },
});
afterAll(() => upstream.stop(true));

function remember(token: string, email: string): void {
  const db = new Database(process.env.CLAUDE_ROUTER_DB as string);
  db.query("INSERT OR REPLACE INTO account_tokens (token_hash, email, first_seen, last_seen) VALUES (?, ?, 'x', 'x')").run(hashToken(token), email);
  db.close();
}

async function call(token: string) {
  const event = new WideEvent();
  event.usage = { tokenHash: hashToken(token), consumer: null, requestId: null, tokens: null };
  const req = new Request("http://router.local/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: "claude-opus-5-5", messages: [] }),
  });
  const res = await forward({
    event, request: req, body: await req.clone().arrayBuffer(),
    decision: { route: "anthropic", upstream: `http://127.0.0.1:${upstream.port}`, stripAuth: false, apiKey: null, reason: "test" },
  });
  return { res, event, text: await res.text() };
}

const liveEmail = (): string => JSON.parse(readFileSync(live.profile, "utf8")).oauthAccount.emailAddress;
const liveToken = (): string => JSON.parse(readFileSync(live.credentials, "utf8")).claudeAiOauth.accessToken;

beforeEach(() => {
  seen.length = 0;
  reset();
  remember("tok-ultra", ULTRA);
  remember("tok-alt", ALT);
});

describe("dual-wield failover", () => {
  test("a limit 429 on the primary swaps the login and retries on the fallback", async () => {
    remember("tok-alt", ALT);
    const { res, event } = await call("tok-alt");
    expect(res.status).toBe(200);
    expect(seen).toEqual(["Bearer tok-alt", "Bearer tok-ultra"]);
    expect(liveEmail()).toBe(ULTRA);
    expect(liveToken()).toBe("tok-ultra");
    expect(JSON.parse(readFileSync(live.profile, "utf8")).numStartups).toBe(7);
    expect(JSON.parse(readFileSync(join(parks.alt, "credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe("tok-alt");
    expect(existsSync(join(parks.ultra, "credentials.json"))).toBe(false);
    expect(event.business.account_failover).toBeDefined();
    const db = new Database(process.env.CLAUDE_ROUTER_DB as string);
    expect((db.query("SELECT limited_until FROM account_limits WHERE email = ?").get(ALT) as { limited_until: string }).limited_until)
      .toBe(new Date(1900000000 * 1000).toISOString());
    db.close();
  });

  test("a fallback whose parked token has expired is swapped in but not retried with", async () => {
    writeFileSync(join(parks.ultra, "credentials.json"), creds("tok-ultra", -60_000));
    const { res, event } = await call("tok-alt");
    expect(res.status).toBe(429);
    expect(seen).toEqual(["Bearer tok-alt"]);
    expect(liveEmail()).toBe(ULTRA);
    expect(event.business.account_failover).toMatchObject({ retried: false });
  });

  test("concurrent limits swap once and all retry on the fallback", async () => {
    const results = await Promise.all([call("tok-alt"), call("tok-alt"), call("tok-alt")]);
    expect(results.map((r) => r.res.status)).toEqual([200, 200, 200]);
    expect(liveEmail()).toBe(ULTRA);
    const db = new Database(process.env.CLAUDE_ROUTER_DB as string);
    expect((db.query("SELECT COUNT(*) AS n FROM account_switches").get() as { n: number }).n).toBe(1);
    db.close();
  });

  test("a 429 that is not a subscription limit passes through untouched", async () => {
    remember("tok-other-429", ALT);
    const { res, text } = await call("tok-other-429");
    expect(res.status).toBe(429);
    expect(text).toContain("per-minute");
    expect(liveEmail()).toBe(ALT);
  });

  test("a limit on a credential we can't place is not acted on", async () => {
    remember("tok-unknown", "someone@else");
    const { res } = await call("tok-unknown");
    expect(res.status).toBe(429);
    expect(seen).toEqual(["Bearer tok-unknown"]);
    expect(liveEmail()).toBe(ALT);
  });

  test("policy: primary over 80% of its 5h swaps to the fallback, and back once it recovers", async () => {
    const db = new Database(process.env.CLAUDE_ROUTER_DB as string);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    db.query("INSERT INTO usage_samples VALUES (?, ?, 'session', '', 85, ?)").run(new Date().toISOString(), ALT, future);
    await policyTick();
    expect(liveEmail()).toBe(ULTRA);
    await policyTick();
    expect(liveEmail()).toBe(ULTRA);
    db.query("INSERT INTO usage_samples VALUES (?, ?, 'session', '', 85, ?)").run(new Date(Date.now() + 1000).toISOString(), ALT, new Date(Date.now() - 1000).toISOString());
    db.close();
    await policyTick();
    expect(liveEmail()).toBe(ALT);
    expect(liveToken()).toBe("tok-alt");
  });

  test("policy: no swap while the fallback's weekly is also over 95%", async () => {
    const db = new Database(process.env.CLAUDE_ROUTER_DB as string);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    db.query("INSERT INTO usage_samples VALUES (?, ?, 'session', '', 90, ?)").run(new Date().toISOString(), ALT, future);
    db.query("INSERT INTO usage_samples VALUES (?, ?, 'weekly_all', '', 97, ?)").run(new Date().toISOString(), ULTRA, future);
    db.close();
    await policyTick();
    expect(liveEmail()).toBe(ALT);
  });

  test("policy: a live login about to refresh is not swapped", async () => {
    writeFileSync(live.credentials, creds("tok-alt", 60_000));
    const db = new Database(process.env.CLAUDE_ROUTER_DB as string);
    db.query("INSERT INTO usage_samples VALUES (?, ?, 'session', '', 85, ?)").run(new Date().toISOString(), ALT, new Date(Date.now() + 3_600_000).toISOString());
    db.close();
    await policyTick();
    expect(liveEmail()).toBe(ALT);
  });
});
