/**
 * The request handler — one wide event per request, no exceptions.
 *
 * Every request that enters leaves exactly one row in wide_events, whether it
 * completed, failed upstream, died mid-stream, or hit a router bug. The
 * handler is exported bare (not bound to a port) so tests drive it directly.
 */
import { ANTHROPIC_UPSTREAM, CODEX_MODELS, CODEX_UPSTREAM, PORT, ZAI_MODELS, ZAI_UPSTREAM, dbPath } from "./config";
import { connect } from "./db";
import { CONSUMER_HEADER, anthropicError, forward } from "./forward";
import { mergedModels } from "./models";
import { decideRoute } from "./route";
import { loadConfig, readLive } from "./usage/accounts";
import { credentialHash } from "./usage/capture";
import { manualSwap } from "./usage/policy";
import { WideEvent } from "./wide-event";

const STARTED_AT = new Date().toISOString();

/**
 * Pull the model out of a JSON request body. A body that claims to be JSON but
 * doesn't parse is client input at a boundary: recorded loud (warn), then
 * forwarded to Anthropic anyway so the caller gets the API's real rejection
 * rather than a router-invented one.
 */
function extractModel(event: WideEvent, request: Request, body: ArrayBuffer | null): string | null {
  if (body === null || body.byteLength === 0) return null;
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch (exc) {
    event.escalate("warn");
    event.setBusiness("body_parse_error", {
      message: "JSON content-type but unparseable body",
      error: String(exc).slice(0, 200),
    });
    return null;
  }
  const model = (parsed as { model?: unknown }).model;
  return typeof model === "string" ? model : null;
}

/**
 * ccr launches Claude Code with _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1 so
 * sessions keep the first-party feature set (1M context, deferred tool
 * loading, ...) despite the custom base URL. The `cache-diagnosis-*` beta is
 * that gate's fingerprint (as of Claude Code 2.1.211): first-party sessions
 * send it on every /v1/messages request, gateway-degraded sessions omit it.
 * Its absence means the session silently regressed to 200k context and eager
 * tool loading — most likely a Claude Code update dropped the flag. Warn once
 * per session so `bun run events --errors` surfaces it.
 */
const FIRST_PARTY_FINGERPRINT = "cache-diagnosis";
const fingerprintWarnedSessions = new Set<string>();

function checkFirstPartyFingerprint(event: WideEvent, request: Request): void {
  const session = event.sessionId ?? "no-session-id";
  if (fingerprintWarnedSessions.has(session)) return;
  const betas = request.headers.get("anthropic-beta") ?? "";
  if (betas.includes(FIRST_PARTY_FINGERPRINT)) return;
  fingerprintWarnedSessions.add(session);
  event.escalate("warn");
  event.setBusiness("first_party_regression", {
    message:
      "anthropic-beta lacks the first-party fingerprint; this session is likely degraded" +
      " to 200k context and eager tool loading. Did a Claude Code update drop" +
      " _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL? Check /context and bin/ccr.",
    betas: betas.slice(0, 500),
  });
}

function statusResponse(event: WideEvent): Response {
  event.routing = { model: null, route: "router", upstream: null, reason: "status endpoint" };
  const conn = connect();
  let counts: { total: number; errorsLastHour: number };
  let lastError: unknown = null;
  try {
    counts = conn
      .query(
        "SELECT COUNT(*) AS total," +
          " SUM(CASE WHEN error = 1 AND created_at > datetime('now', '-1 hour') THEN 1 ELSE 0 END) AS errorsLastHour" +
          " FROM wide_events",
      )
      .get() as { total: number; errorsLastHour: number };
    lastError = conn
      .query(
        "SELECT id, created_at, method, path, model, route, status_code, data" +
          " FROM wide_events WHERE error = 1 ORDER BY created_at DESC LIMIT 1",
      )
      .get();
  } finally {
    conn.close();
  }
  event.statusCode = 200;
  event.persist();
  return Response.json({
    startedAt: STARTED_AT,
    config: {
      port: PORT,
      anthropicUpstream: ANTHROPIC_UPSTREAM,
      codexUpstream: CODEX_UPSTREAM,
      codexModels: CODEX_MODELS,
      zaiUpstream: ZAI_UPSTREAM,
      zaiModels: ZAI_MODELS,
      db: dbPath(),
    },
    events: { total: counts.total, errorsLastHour: counts.errorsLastHour ?? 0 },
    lastError,
  });
}

/**
 * GET: which account ~/.claude is on. POST ?to=<name|primary|fallback>[&hold=<minutes>]:
 * swap now and keep the policy off it for `hold` minutes (default 60). POST needs the
 * x-router-admin header, which a browser page can't send cross-origin without a preflight
 * this server never answers.
 */
async function accountEndpoint(event: WideEvent, request: Request, url: URL): Promise<Response> {
  event.routing = { model: null, route: "router", upstream: null, reason: "account endpoint" };
  const cfg = loadConfig();
  if (request.method === "POST") {
    if (request.headers.get("x-router-admin") !== "1") {
      event.statusCode = 403;
      event.persist();
      return Response.json({ error: "POST /router/account needs the x-router-admin: 1 header" }, { status: 403 });
    }
    const to = url.searchParams.get("to") ?? "";
    const hold = Number(url.searchParams.get("hold") ?? "60");
    if (!(hold >= 0)) {
      event.statusCode = 400;
      event.persist();
      return Response.json({ error: `hold must be a number of minutes, got "${url.searchParams.get("hold")}"` }, { status: 400 });
    }
    const target = cfg.accounts.find((a) => a.name === to || a.role === to || a.email === to);
    if (!target) {
      event.statusCode = 400;
      event.persist();
      return Response.json({ error: `no account "${to}"; have ${cfg.accounts.map((a) => `${a.name} (${a.role})`).join(", ")}` }, { status: 400 });
    }
    await manualSwap(target, hold);
  }
  const live = await readLive(cfg);
  event.statusCode = 200;
  event.persist();
  return Response.json({ live: cfg.accounts.find((a) => a.email === live.email)?.name ?? live.email, email: live.email });
}

export async function handle(request: Request): Promise<Response> {
  const event = new WideEvent();
  const url = new URL(request.url);
  event.method = request.method;
  event.path = url.pathname;
  event.sessionId = request.headers.get("x-claude-code-session-id");

  try {
    // Claude Code probes HEAD / at startup to check connectivity. The router is
    // the thing being probed — answering here keeps the expected 404-from-
    // Anthropic out of the error ledger.
    if (url.pathname === "/" && request.method === "HEAD") {
      event.routing = { model: null, route: "router", upstream: null, reason: "connectivity probe" };
      event.statusCode = 200;
      event.persist();
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/router/status" && request.method === "GET") {
      return statusResponse(event);
    }
    if (url.pathname === "/router/account") {
      return await accountEndpoint(event, request, url);
    }
    if (url.pathname === "/v1/models" && request.method === "GET") {
      return await mergedModels(event, request);
    }

    const body =
      request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
    event.stream.requestBytes = body?.byteLength ?? 0;

    const model = extractModel(event, request, body);
    const decision = decideRoute(model);
    if (decision.route === "anthropic" && url.pathname === "/v1/messages") checkFirstPartyFingerprint(event, request);
    if (url.pathname === "/v1/messages") {
      event.usage = {
        // Only the Anthropic leg rides a subscription credential we track accounts by.
        tokenHash: decision.route === "anthropic" ? credentialHash(request.headers) : null,
        consumer: request.headers.get(CONSUMER_HEADER),
        requestId: null,
        tokens: null,
      };
    }
    event.routing = {
      model,
      route: decision.route,
      upstream: decision.upstream,
      reason: decision.reason,
    };
    return await forward({ event, request, body, decision });
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    event.statusCode = 500;
    event.setError(exc instanceof Error ? exc.constructor.name : "Error", message);
    event.persist();
    return anthropicError(500, `claude-router internal error: ${message}`);
  }
}
