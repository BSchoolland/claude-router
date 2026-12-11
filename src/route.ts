/**
 * The routing decision — the one piece of logic this whole project exists for.
 *
 * claude-* models (and Anthropic's own aliases, defensively) go verbatim to
 * api.anthropic.com with the caller's subscription OAuth intact. Everything
 * glm-* goes to z.ai with the router's z.ai key in place of the caller's
 * credentials. Everything else goes to the local translation proxy, which
 * holds its own provider credentials. Every decision carries a human-readable reason that lands on
 * the wide event, so a surprising route is self-explaining in the row.
 */
import { ANTHROPIC_UPSTREAM, CODEX_UPSTREAM, ZAI_UPSTREAM, zaiApiKey } from "./config";
import type { Route } from "./wide-event";

export interface RouteDecision {
  route: Route;
  upstream: string;
  /** Strip Authorization/x-api-key/cookie before forwarding. */
  stripAuth: boolean;
  /** Sent as x-api-key after stripping, for upstreams the router holds a key for. */
  apiKey: string | null;
  reason: string;
}

/**
 * Claude Code resolves aliases to full claude-* IDs before sending, so these
 * should never appear in a request body — but if one ever does, sending
 * "sonnet" to the codex proxy would be a confusing 400 from the wrong system.
 */
const ANTHROPIC_ALIASES = new Set(["sonnet", "opus", "haiku", "fable", "opusplan"]);

const TO_ANTHROPIC: Omit<RouteDecision, "reason"> = {
  route: "anthropic",
  upstream: ANTHROPIC_UPSTREAM,
  stripAuth: false,
  apiKey: null,
};

const TO_CODEX: Omit<RouteDecision, "reason"> = {
  route: "codex-proxy",
  upstream: CODEX_UPSTREAM,
  stripAuth: true,
  apiKey: null,
};

export function decideRoute(model: string | null): RouteDecision {
  if (model === null) {
    return { ...TO_ANTHROPIC, reason: "no model in request; Anthropic is the API of record" };
  }
  const base = model.replace(/\[1m\]$/, "");
  if (base.startsWith("claude-")) {
    return { ...TO_ANTHROPIC, reason: "claude-* model id" };
  }
  if (ANTHROPIC_ALIASES.has(base)) {
    return { ...TO_ANTHROPIC, reason: `unresolved Anthropic alias "${model}"` };
  }
  if (base.startsWith("glm-")) {
    return {
      route: "zai",
      upstream: ZAI_UPSTREAM,
      stripAuth: true,
      apiKey: zaiApiKey(),
      reason: "glm-* model id",
    };
  }
  return { ...TO_CODEX, reason: "non-Anthropic model id" };
}
