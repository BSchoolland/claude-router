/**
 * Which subscription account ~/.claude is logged into, and moving between them.
 *
 * One owner per login: the active account's credentials live only in ~/.claude
 * (Claude Code refreshes them); every other account's live only in its park
 * directory, untouched. A swap copies the live login into its park, then
 * atomically moves the target's park file over the live one, so no login ever
 * has two usable copies for longer than that one rename.
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { ANTHROPIC_UPSTREAM, accountsFile } from "../config";
import { emailForToken, hashToken, rememberToken } from "./capture";

export interface Account {
  name: string;
  email: string;
  park: string;
  role: "primary" | "fallback";
}

interface AccountsConfig {
  live: { credentials: string; profile: string };
  accounts: Account[];
}

interface OAuth {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

const expand = (p: string): string => (p.startsWith("~/") ? homedir() + p.slice(1) : p);

export function loadConfig(): AccountsConfig {
  const cfg = JSON.parse(readFileSync(accountsFile(), "utf8")) as AccountsConfig;
  for (const a of cfg.accounts) a.park = expand(a.park);
  cfg.live = { credentials: expand(cfg.live.credentials), profile: expand(cfg.live.profile) };
  if (cfg.accounts.filter((a) => a.role === "primary").length !== 1 || cfg.accounts.filter((a) => a.role === "fallback").length !== 1) {
    throw new Error(`${accountsFile()} needs exactly one primary and one fallback account`);
  }
  return cfg;
}

export function byRole(cfg: AccountsConfig, role: Account["role"]): Account {
  return cfg.accounts.find((a) => a.role === role) as Account;
}

export interface LiveLogin {
  email: string;
  oauth: OAuth;
  raw: string;
}

/**
 * The live login and whose it is. Identity comes from the token itself (asked of
 * Anthropic once per token, then remembered), never from ~/.claude.json, which
 * running sessions rewrite from memory and can leave naming the wrong account.
 */
export async function readLive(cfg: AccountsConfig = loadConfig()): Promise<LiveLogin> {
  const raw = readFileSync(cfg.live.credentials, "utf8");
  const oauth = (JSON.parse(raw) as { claudeAiOauth: OAuth }).claudeAiOauth;
  const hash = hashToken(oauth.accessToken);
  let email = emailForToken(hash);
  if (email === null) {
    const res = await fetch(`${ANTHROPIC_UPSTREAM}/api/oauth/profile`, {
      headers: { authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`cannot identify the live login: profile returned HTTP ${res.status}`);
    email = ((await res.json()) as { account: { email: string } }).account.email;
    rememberToken(hash, email);
  }
  return { email, oauth, raw };
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.router-tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * Make `target` the ~/.claude login. Returns the email that was live before.
 * Throws (and changes nothing) if the target has no parked login.
 */
export async function activate(target: Account, cfg: AccountsConfig = loadConfig()): Promise<string> {
  const live = await readLive(cfg);
  if (live.email === target.email) return live.email;
  const outgoing = cfg.accounts.find((a) => a.email === live.email);
  if (!outgoing) throw new Error(`~/.claude is logged into ${live.email}, which is not in ${accountsFile()}; refusing to swap it away`);

  const targetCreds = join(target.park, "credentials.json");
  const targetAccount = join(target.park, "oauthAccount.json");
  if (!existsSync(targetCreds) || !existsSync(targetAccount)) {
    throw new Error(`${target.name} has no parked login in ${target.park}`);
  }
  const profile = JSON.parse(readFileSync(cfg.live.profile, "utf8")) as { oauthAccount?: { emailAddress?: string } };
  const outgoingAccount = profile.oauthAccount?.emailAddress === outgoing.email
    ? JSON.stringify(profile.oauthAccount, null, 2)
    : readFileSync(join(outgoing.park, "oauthAccount.json"), "utf8");

  atomicWrite(join(outgoing.park, "credentials.json"), live.raw);
  atomicWrite(join(outgoing.park, "oauthAccount.json"), outgoingAccount);
  renameSync(targetCreds, cfg.live.credentials);
  // ~/.claude.json is rewritten by running sessions too; re-read right before replacing.
  const current = JSON.parse(readFileSync(cfg.live.profile, "utf8")) as Record<string, unknown>;
  current.oauthAccount = JSON.parse(readFileSync(targetAccount, "utf8"));
  atomicWrite(cfg.live.profile, JSON.stringify(current, null, 2));
  return live.email;
}
