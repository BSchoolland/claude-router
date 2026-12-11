/**
 * End-to-end tests through the real handler against fake upstreams.
 *
 * Env is pointed at the fakes BEFORE the router modules load (config reads env
 * at import time), so everything below exercises the same code paths a live
 * session does — routing, header hygiene, streaming, event persistence.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";

interface Captured {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function captureServer(respond: (req: Request) => Response | Promise<Response>) {
  const captured: Captured[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      captured.push({
        path: new URL(req.url).pathname,
        method: req.method,
        headers: Object.fromEntries(req.headers.entries()),
        body: await req.text(),
      });
      return respond(req);
    },
  });
  return { server, captured, url: `http://127.0.0.1:${server.port}` };
}

const anthropicFake = captureServer((req) => {
  const path = new URL(req.url).pathname;
  if (path === "/v1/models") {
    return Response.json({
      data: [
        { type: "model", id: "claude-sonnet-5", display_name: "Claude Sonnet 5", created_at: "2025-09-29T00:00:00Z" },
        { type: "model", id: "claude-opus-4-8", display_name: "Claude Opus 4.8", created_at: "2025-12-01T00:00:00Z" },
      ],
      has_more: false,
    });
  }
  return Response.json(
    {
      ok: true,
      from: "anthropic",
      usage: {
        input_tokens: 3,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 40,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 30 },
      },
    },
    { headers: { "request-id": "req_json_1" } },
  );
});

const codexFake = captureServer(
  () => new Response('{"ok":true,"from":"codex","usage":{"input_tokens":4,"output_tokens":6}}', { headers: { "content-type": "application/json" } }),
);

const zaiFake = captureServer(
  () => new Response('{"ok":true,"from":"zai"}', { headers: { "content-type": "application/json" } }),
);

const dbFile = join(mkdtempSync(join(tmpdir(), "claude-router-test-")), "router.db");
process.env.CLAUDE_ROUTER_DB = dbFile;
process.env.CLAUDE_ROUTER_ANTHROPIC_UPSTREAM = anthropicFake.url;
process.env.CLAUDE_ROUTER_CODEX_UPSTREAM = codexFake.url;
process.env.CLAUDE_ROUTER_CODEX_MODELS = "gpt-5.6-sol,gpt-5.6-luna";
process.env.CLAUDE_ROUTER_ZAI_UPSTREAM = zaiFake.url;
process.env.CLAUDE_ROUTER_ZAI_MODELS = "glm-5.3";
process.env.CLAUDE_ROUTER_ZAI_API_KEY = "zai-test-key";
process.env.CLAUDE_ROUTER_AUTH_HELPER = "0"; // never spawn terminals from tests

const { handle } = await import("../server");
const { decideRoute } = await import("../route");
const { maybeLaunchAuthHelper, resetAuthHelperForTests } = await import("../auth-helper");
const { WideEvent } = await import("../wide-event");

interface EventRow {
  model: string | null;
  route: string | null;
  status_code: number;
  error: number;
  data: string;
}

function lastEvent(): EventRow {
  const conn = new Database(dbFile);
  try {
    const row = conn
      .query("SELECT * FROM wide_events ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as EventRow | null;
    if (row === null) throw new Error("no wide event persisted");
    return row;
  } finally {
    conn.close();
  }
}

function messagesRequest(model: string, extraHeaders: Record<string, string> = {}): Request {
  return new Request("http://router.local/v1/messages?beta=true", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer sk-ant-oat01-SECRET",
      "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,cache-diagnosis-2026-04-07",
      "x-claude-code-session-id": "session-123",
      ...extraHeaders,
    },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
}

beforeEach(() => {
  anthropicFake.captured.length = 0;
  codexFake.captured.length = 0;
  zaiFake.captured.length = 0;
});

afterAll(() => {
  anthropicFake.server.stop(true);
  codexFake.server.stop(true);
  zaiFake.server.stop(true);
});

interface UsageRow {
  token_hash: string | null;
  consumer: string | null;
  session_id: string | null;
  request_id: string | null;
  model: string | null;
  input: number;
  output: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_read: number;
  has_usage: number;
}

function lastUsage(): UsageRow | null {
  const conn = new Database(dbFile);
  try {
    return conn.query("SELECT * FROM usage_requests ORDER BY finished_at DESC, rowid DESC LIMIT 1").get() as UsageRow | null;
  } finally {
    conn.close();
  }
}

describe("usage tracking", () => {
  test("JSON response usage is recorded against the credential hash and consumer", async () => {
    const res = await handle(messagesRequest("claude-opus-5-5", { "x-usage-consumer": "cell" }));
    await res.text();
    expect(anthropicFake.captured[0]!.headers["x-usage-consumer"]).toBeUndefined();
    const { hashToken } = await import("../usage/capture");
    const row = lastUsage();
    expect(row).toMatchObject({
      token_hash: hashToken("sk-ant-oat01-SECRET"),
      consumer: "cell",
      session_id: "session-123",
      request_id: "req_json_1",
      model: "claude-opus-5-5",
      input: 3,
      output: 5,
      cache_write_5m: 10,
      cache_write_1h: 30,
      cache_read: 100,
      has_usage: 1,
    });
    expect(lastEvent().error).toBe(0);
  });

  test("SSE usage is assembled across chunk boundaries; message_delta wins", async () => {
    const start = JSON.stringify({
      type: "message_start",
      message: { usage: { input_tokens: 7, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 1 } },
    });
    const delta = JSON.stringify({ type: "message_delta", usage: { output_tokens: 250 } });
    const body = `event: message_start\ndata: ${start}\n\nevent: message_delta\ndata: ${delta}\n\n`;
    const cut = body.indexOf("cache_read") + 3;
    const sse = captureServer(() => {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(body.slice(0, cut)));
          c.enqueue(enc.encode(body.slice(cut)));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "request-id": "req_sse_1" } });
    });
    try {
      const event = new WideEvent();
      event.usage = { tokenHash: "h", consumer: null, requestId: null, tokens: null };
      const req = messagesRequest("claude-opus-5-5");
      const { forward } = await import("../forward");
      const res = await forward({
        event,
        request: req,
        body: await req.clone().arrayBuffer(),
        decision: { route: "anthropic", upstream: sse.url, stripAuth: false, apiKey: null, reason: "test" },
      });
      await res.text();
      expect(event.usage.requestId).toBe("req_sse_1");
      expect(event.usage.tokens).toEqual({ input: 7, output: 250, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 900 });
    } finally {
      sse.server.stop(true);
    }
  });

  test("a 2xx messages response with no usage is flagged, not silently dropped", async () => {
    const bare = captureServer(() => Response.json({ ok: true }));
    try {
      const event = new WideEvent();
      event.usage = { tokenHash: "h", consumer: null, requestId: null, tokens: null };
      const req = messagesRequest("claude-opus-5-5");
      const { forward } = await import("../forward");
      const res = await forward({
        event,
        request: req,
        body: await req.clone().arrayBuffer(),
        decision: { route: "anthropic", upstream: bare.url, stripAuth: false, apiKey: null, reason: "test" },
      });
      await res.text();
      expect(event.level).toBe("warn");
      expect(event.business.usage_missing).toBeDefined();
      expect(lastUsage()?.has_usage).toBe(0);
    } finally {
      bare.server.stop(true);
    }
  });

  test("non-anthropic legs record usage with no credential hash", async () => {
    await (await handle(messagesRequest("gpt-5.6-sol", { "x-usage-consumer": "benbot:t1" }))).text();
    expect(lastUsage()).toMatchObject({ model: "gpt-5.6-sol", token_hash: null, consumer: "benbot:t1", input: 4, output: 6, has_usage: 1 });
  });
});

describe("decideRoute", () => {
  test("claude-* goes to anthropic with auth intact", () => {
    const d = decideRoute("claude-sonnet-5");
    expect(d.route).toBe("anthropic");
    expect(d.stripAuth).toBe(false);
  });

  test("non-claude model goes to codex proxy with auth stripped", () => {
    const d = decideRoute("gpt-5.6-sol");
    expect(d.route).toBe("codex-proxy");
    expect(d.stripAuth).toBe(true);
  });

  test("glm-* goes to z.ai with the router's key", () => {
    const d = decideRoute("glm-5.3");
    expect(d.route).toBe("zai");
    expect(d.stripAuth).toBe(true);
    expect(d.apiKey).toBe("zai-test-key");
  });

  test("glm-* without a z.ai key throws instead of routing elsewhere", () => {
    const key = process.env.CLAUDE_ROUTER_ZAI_API_KEY;
    delete process.env.CLAUDE_ROUTER_ZAI_API_KEY;
    try {
      expect(() => decideRoute("glm-5.3")).toThrow("CLAUDE_ROUTER_ZAI_API_KEY");
    } finally {
      process.env.CLAUDE_ROUTER_ZAI_API_KEY = key;
    }
  });

  test("unresolved aliases and [1m] variants stay on anthropic", () => {
    expect(decideRoute("sonnet").route).toBe("anthropic");
    expect(decideRoute("sonnet[1m]").route).toBe("anthropic");
    expect(decideRoute(null).route).toBe("anthropic");
  });
});

describe("forwarding", () => {
  test("claude model is forwarded to anthropic with OAuth preserved", async () => {
    const res = await handle(messagesRequest("claude-sonnet-5"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, from: "anthropic" });

    const seen = anthropicFake.captured[0]!;
    expect(seen.headers["authorization"]).toBe("Bearer sk-ant-oat01-SECRET");
    expect(seen.headers["anthropic-beta"]).toContain("oauth-2025-04-20");
    expect(seen.headers["accept-encoding"]).toBe("identity");

    const row = lastEvent();
    expect(row.route).toBe("anthropic");
    expect(row.model).toBe("claude-sonnet-5");
    expect(row.error).toBe(0);
    expect(JSON.parse(row.data).sessionId).toBe("session-123");
  });

  test("non-claude model is forwarded to codex proxy with credentials stripped", async () => {
    const res = await handle(messagesRequest("gpt-5.6-sol", { "x-api-key": "sk-ant-real" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, from: "codex" });

    const seen = codexFake.captured[0]!;
    expect(seen.headers["authorization"]).toBeUndefined();
    expect(seen.headers["x-api-key"]).toBeUndefined();
    expect(seen.headers["anthropic-beta"]).toContain("claude-code-20250219");
    expect(JSON.parse(seen.body).model).toBe("gpt-5.6-sol");

    expect(anthropicFake.captured.length).toBe(0);
    const row = lastEvent();
    expect(row.route).toBe("codex-proxy");
  });

  test("glm model is forwarded to z.ai with OAuth replaced by the z.ai key", async () => {
    const res = await handle(messagesRequest("glm-5.3", { cookie: "session=abc" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, from: "zai" });

    const seen = zaiFake.captured[0]!;
    expect(seen.path).toBe("/v1/messages");
    expect(seen.headers["authorization"]).toBeUndefined();
    expect(seen.headers["cookie"]).toBeUndefined();
    expect(seen.headers["x-api-key"]).toBe("zai-test-key");

    expect(anthropicFake.captured.length).toBe(0);
    expect(codexFake.captured.length).toBe(0);
    expect(lastEvent().route).toBe("zai");
  });

  test("SSE streams pass through byte-identical and are counted", async () => {
    const sseBody =
      "event: message_start\ndata: {}\n\n" +
      "event: content_block_delta\ndata: {}\n\n" +
      "event: message_stop\ndata: {}\n\n";
    const sse = captureServer(
      () => new Response(sseBody, { headers: { "content-type": "text/event-stream" } }),
    );
    try {
      const { forward } = await import("../forward");
      const { WideEvent } = await import("../wide-event");
      const event = new WideEvent();
      const req = messagesRequest("claude-sonnet-5");
      const res = await forward({
        event,
        request: req,
        body: await req.clone().arrayBuffer(),
        decision: {
          route: "anthropic",
          upstream: sse.url,
          stripAuth: false,
          apiKey: null,
          reason: "test",
        },
      });
      const text = await res.text();
      expect(text).toBe(sseBody);
      expect(event.stream.sseEvents).toBe(3);
      expect(event.stream.responseBytes).toBe(new TextEncoder().encode(sseBody).byteLength);
      expect(event.stream.firstByteMs).not.toBeNull();
    } finally {
      sse.server.stop(true);
    }
  });

  test("upstream 4xx propagates and captures the error body on the event", async () => {
    const failing = captureServer(
      () =>
        new Response('{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}', {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );
    try {
      const { forward } = await import("../forward");
      const { WideEvent } = await import("../wide-event");
      const event = new WideEvent();
      const req = messagesRequest("claude-sonnet-5");
      const res = await forward({
        event,
        request: req,
        body: await req.clone().arrayBuffer(),
        decision: { route: "anthropic", upstream: failing.url, stripAuth: false, apiKey: null, reason: "test" },
      });
      expect(res.status).toBe(400);
      const errBody = (await res.json()) as { error: { message: string } };
      expect(errBody.error.message).toBe("bad");
      expect(event.error?.code).toBe("UPSTREAM_400");
      expect(event.error?.upstreamBody).toContain("invalid_request_error");
    } finally {
      failing.server.stop(true);
    }
  });

  test("unreachable upstream returns a loud 502 in Anthropic error shape", async () => {
    const { forward } = await import("../forward");
    const { WideEvent } = await import("../wide-event");
    const event = new WideEvent();
    const req = messagesRequest("gpt-5.6-sol");
    const res = await forward({
      event,
      request: req,
      body: await req.clone().arrayBuffer(),
      decision: {
        route: "codex-proxy",
        upstream: "http://127.0.0.1:1", // nothing listens here
        stripAuth: true,
        apiKey: null,
        reason: "test",
      },
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { type: string; error: { message: string } };
    expect(body.type).toBe("error");
    expect(body.error.message).toContain("unreachable");
    expect(event.error?.code).toBe("UPSTREAM_UNREACHABLE");
  });
});

describe("model discovery", () => {
  test("merged /v1/models is anthropic live list plus configured codex and z.ai models", async () => {
    const res = await handle(
      new Request("http://router.local/v1/models?limit=1000", {
        headers: { authorization: "Bearer sk-ant-oat01-SECRET" },
      }),
    );
    expect(res.status).toBe(200);
    const list = (await res.json()) as { data: { id: string }[] };
    const ids = list.data.map((m: { id: string }) => m.id);
    expect(ids).toEqual(["claude-sonnet-5", "claude-opus-4-8", "gpt-5.6-sol", "gpt-5.6-luna", "glm-5.3"]);

    const seen = anthropicFake.captured[0]!;
    expect(seen.path).toBe("/v1/models");
    expect(seen.headers["authorization"]).toBe("Bearer sk-ant-oat01-SECRET");
  });
});

describe("first-party fingerprint", () => {
  function business(row: EventRow): Record<string, unknown> {
    return (JSON.parse(row.data) as { business?: Record<string, unknown> }).business ?? {};
  }

  // The event persists when the response stream is drained, not when handle()
  // returns — consume the body before reading the row.
  async function handled(request: Request): Promise<EventRow> {
    const res = await handle(request);
    await res.text();
    return lastEvent();
  }

  test("anthropic-leg request missing the fingerprint warns once per session", async () => {
    const degraded = {
      "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
      "x-claude-code-session-id": "degraded-session",
    };
    const first = await handled(messagesRequest("claude-opus-4-8", degraded));
    expect(first.error).toBe(1);
    expect(business(first).first_party_regression).toMatchObject({
      message: expect.stringContaining("200k context"),
    });

    const second = await handled(messagesRequest("claude-opus-4-8", degraded));
    expect(business(second).first_party_regression).toBeUndefined();
  });

  test("healthy fingerprint stays silent", async () => {
    const row = await handled(
      messagesRequest("claude-opus-4-8", { "x-claude-code-session-id": "healthy-session" }),
    );
    expect(row.error).toBe(0);
    expect(business(row).first_party_regression).toBeUndefined();
  });

  test("codex leg is exempt", async () => {
    const row = await handled(
      messagesRequest("gpt-5.6-sol", {
        "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
        "x-claude-code-session-id": "codex-session",
      }),
    );
    expect(row.error).toBe(0);
    expect(business(row).first_party_regression).toBeUndefined();
  });
});

describe("auth helper", () => {
  test("codex 401 launches the login terminal once, then debounces", () => {
    process.env.CLAUDE_ROUTER_AUTH_HELPER = "1";
    resetAuthHelperForTests();
    const launches: string[] = [];
    try {
      const first = new WideEvent();
      maybeLaunchAuthHelper(first, (cmd) => launches.push(cmd));
      expect(launches.length).toBe(1);
      expect(launches[0]).toContain("codex auth login");
      expect(first.business.auth_helper).toMatchObject({
        message: expect.stringContaining("opened a terminal"),
      });

      const second = new WideEvent();
      maybeLaunchAuthHelper(second, (cmd) => launches.push(cmd));
      expect(launches.length).toBe(1);
      expect(second.business.auth_helper).toMatchObject({ suppressed: true });
    } finally {
      process.env.CLAUDE_ROUTER_AUTH_HELPER = "0";
      resetAuthHelperForTests();
    }
  });

  test("a failed launch is recorded loudly and re-arms the debounce", () => {
    process.env.CLAUDE_ROUTER_AUTH_HELPER = "1";
    resetAuthHelperForTests();
    try {
      const event = new WideEvent();
      maybeLaunchAuthHelper(event, () => {
        throw new Error("no terminal available");
      });
      expect(event.business.auth_helper).toMatchObject({ failed: true });

      const retry = new WideEvent();
      const launches: string[] = [];
      maybeLaunchAuthHelper(retry, (cmd) => launches.push(cmd));
      expect(launches.length).toBe(1);
    } finally {
      process.env.CLAUDE_ROUTER_AUTH_HELPER = "0";
      resetAuthHelperForTests();
    }
  });

  test("disabled helper records why it did nothing", () => {
    const event = new WideEvent();
    const launches: string[] = [];
    maybeLaunchAuthHelper(event, (cmd) => launches.push(cmd));
    expect(launches.length).toBe(0);
    expect(event.business.auth_helper).toMatchObject({
      message: expect.stringContaining("disabled"),
    });
  });
});

describe("router endpoints", () => {
  test("HEAD / connectivity probe is answered by the router, not forwarded", async () => {
    const res = await handle(new Request("http://router.local/", { method: "HEAD" }));
    expect(res.status).toBe(200);
    expect(anthropicFake.captured.length).toBe(0);
    const row = lastEvent();
    expect(row.route).toBe("router");
    expect(row.error).toBe(0);
  });


  test("/router/status reports config and event counts", async () => {
    const res = await handle(new Request("http://router.local/router/status"));
    expect(res.status).toBe(200);
    const status = (await res.json()) as {
      config: { codexModels: string[] };
      events: { total: number };
    };
    expect(status.config.codexModels).toEqual(["gpt-5.6-sol", "gpt-5.6-luna"]);
    expect(status.events.total).toBeGreaterThan(0);
  });
});
