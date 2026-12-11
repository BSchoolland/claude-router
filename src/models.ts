/**
 * Merged /v1/models — how every model lands in Claude Code's /model picker.
 *
 * Anthropic's live list (fetched with the caller's own credentials) is merged
 * with the configured codex-leg models. The codex side is a static config list
 * on purpose: it changes only when the proxy is reconfigured, and a static
 * list keeps discovery deterministic even when the proxy is down.
 *
 * If the Anthropic call fails, the failure propagates verbatim — a session
 * whose discovery breaks should see the real error, not a quietly shorter
 * model list.
 */
import { ANTHROPIC_UPSTREAM, CODEX_MODELS, ZAI_MODELS } from "./config";
import { anthropicError, filterRequestHeaders } from "./forward";
import { impossible } from "./impossible";
import type { WideEvent } from "./wide-event";

interface ModelEntry {
  type: "model";
  id: string;
  display_name: string;
  created_at: string;
}

/** Anthropic's /v1/models list shape; extra fields pass through untouched. */
interface ModelList {
  data: ModelEntry[];
  [key: string]: unknown;
}

export async function mergedModels(event: WideEvent, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const target = ANTHROPIC_UPSTREAM + url.pathname + url.search;
  event.routing = {
    model: null,
    route: "router",
    upstream: target,
    reason: "merged model discovery",
  };

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: "GET",
      headers: filterRequestHeaders(request.headers, false),
    });
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    event.statusCode = 502;
    event.setError("UPSTREAM_UNREACHABLE", `${target}: ${message}`);
    event.persist();
    return anthropicError(502, `claude-router: model discovery unreachable (${target}): ${message}`);
  }

  event.statusCode = upstream.status;
  if (!upstream.ok) {
    const body = await upstream.text();
    event.setError(`UPSTREAM_${upstream.status}`, "Anthropic /v1/models failed", body.slice(0, 2048));
    event.persist();
    return new Response(body, {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
    });
  }

  const list = (await upstream.json()) as ModelList;
  if (!Array.isArray(list.data)) {
    impossible(event, "Anthropic /v1/models returned no data array", {
      keys: Object.keys(list),
    });
  }

  const existing = new Set(list.data.map((m) => m.id));
  const extra = (ids: readonly string[], via: string): ModelEntry[] =>
    ids.filter((id) => !existing.has(id)).map((id) => ({
      type: "model",
      id,
      display_name: `${id} (${via})`,
      created_at: "2026-01-01T00:00:00Z",
    }));
  const codex = extra(CODEX_MODELS, "codex proxy");
  const zai = extra(ZAI_MODELS, "z.ai");
  list.data = [...list.data, ...codex, ...zai];

  event.setBusiness("models", {
    anthropic: existing.size,
    codex: codex.length,
    zai: zai.length,
  });
  event.persist();
  return Response.json(list);
}
