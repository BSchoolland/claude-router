/**
 * Runtime configuration — environment-driven, with sane defaults.
 *
 * The router has exactly three moving parts an operator might repoint: where it
 * listens, where the real Anthropic API lives, and where the translation proxy
 * for non-Anthropic models lives. Everything else derives from those.
 */
import { join } from "node:path";
import { homedir } from "node:os";

export const PORT = intEnv("CLAUDE_ROUTER_PORT", 18800);

/** Upstream for claude-* models: requests are forwarded byte-for-byte. */
export const ANTHROPIC_UPSTREAM =
  process.env.CLAUDE_ROUTER_ANTHROPIC_UPSTREAM ?? "https://api.anthropic.com";

/**
 * Upstream for every non-claude model: an Anthropic-Messages-speaking
 * translation proxy (raine/claude-code-proxy by default) that holds its own
 * provider credentials. Auth headers are stripped before forwarding here —
 * the Anthropic OAuth token must never leave this machine for a non-Anthropic
 * destination, even a local one.
 */
export const CODEX_UPSTREAM =
  process.env.CLAUDE_ROUTER_CODEX_UPSTREAM ?? "http://127.0.0.1:18765";

/**
 * Models advertised for the codex upstream in the merged /v1/models response.
 * A static list, not live discovery: the translation proxy's model set only
 * changes when it's reconfigured, and a static list keeps /v1/models
 * deterministic when the proxy is down. Override with a comma-separated
 * CLAUDE_ROUTER_CODEX_MODELS.
 */
export const CODEX_MODELS: readonly string[] = (
  process.env.CLAUDE_ROUTER_CODEX_MODELS ??
  "gpt-5.6-sol,gpt-5.6-terra,gpt-5.6-luna,gpt-5.5"
)
  .split(",")
  .map((m) => m.trim())
  .filter((m) => m.length > 0);

/**
 * Upstream for glm-* models: z.ai's Anthropic-compatible endpoint, served by
 * the GLM Coding Plan. Caller credentials are stripped and replaced with the
 * z.ai key, so the Anthropic OAuth token never reaches z.ai.
 */
export const ZAI_UPSTREAM =
  process.env.CLAUDE_ROUTER_ZAI_UPSTREAM ?? "https://api.z.ai/api/anthropic";

export const ZAI_MODELS: readonly string[] = (
  process.env.CLAUDE_ROUTER_ZAI_MODELS ?? "glm-5.3,glm-5.3-flash"
)
  .split(",")
  .map((m) => m.trim())
  .filter((m) => m.length > 0);

/** Read per request so a missing key fails the glm request, not router startup. */
export function zaiApiKey(): string {
  const key = process.env.CLAUDE_ROUTER_ZAI_API_KEY;
  if (!key) throw new Error("CLAUDE_ROUTER_ZAI_API_KEY is not set; glm-* models cannot route to z.ai");
  return key;
}

/** Read dynamically so tests can repoint the DB per-case. */
export function dbPath(): string {
  return (
    process.env.CLAUDE_ROUTER_DB ?? join(homedir(), ".local/share/claude-router/router.db")
  );
}

/** JSON list of subscription credential sources the usage poller samples. */
export function accountsFile(): string {
  return (
    process.env.CLAUDE_ROUTER_ACCOUNTS ?? join(homedir(), ".config/claude-router/accounts.json")
  );
}

/** How much of a non-2xx upstream response body to keep on the wide event. */
export const ERROR_BODY_CAPTURE_BYTES = 2048;

/**
 * When the codex leg returns 401, pop a terminal running the login flow
 * instead of leaving a dead "Authentication failed" in the session.
 * Read dynamically so tests can flip it per-case.
 */
export function authHelperEnabled(): boolean {
  return process.env.CLAUDE_ROUTER_AUTH_HELPER !== "0";
}

export function authHelperCmd(): string {
  return (
    process.env.CLAUDE_ROUTER_AUTH_HELPER_CMD ??
    `kitty sh -c '` +
      `echo "The codex leg of claude-router needs a login:"; echo; ` +
      `claude-code-proxy codex auth login; echo; ` +
      `read -p "Done - press Enter to close"'`
  );
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (Number.isNaN(value)) {
    throw new Error(`${name} must be an integer, got "${raw}"`);
  }
  return value;
}
