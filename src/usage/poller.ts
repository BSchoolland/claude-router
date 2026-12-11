/**
 * Samples the live account's subscription meter (/api/oauth/usage) once a minute,
 * learns which credential hash belongs to which account, and runs the account
 * policy every POLICY_INTERVAL.
 *
 * Only the live ~/.claude login is ever used: Claude Code keeps it fresh. Parked
 * logins are never touched (see accounts.ts), so their meters aren't sampled.
 */
import { existsSync } from "node:fs";

import { ANTHROPIC_UPSTREAM, accountsFile } from "../config";
import { connect } from "../db";
import { loadConfig, readLive } from "./accounts";
import { hashToken, rememberToken } from "./capture";
import { POLICY_INTERVAL_MS, policyTick } from "./policy";

interface Limit {
  kind: string;
  percent: number;
  percent_precise?: number;
  resets_at: string | null;
  scope?: { model?: { display_name?: string } } | null;
}

export const POLL_INTERVAL_MS = 60_000;

let lastProblem: string | null = null;

function problem(message: string): void {
  if (message !== lastProblem) console.error(`usage poller: ${message}`);
  lastProblem = message;
}

async function pollOnce(): Promise<void> {
  const live = await readLive(loadConfig());
  const now = new Date().toISOString();
  rememberToken(hashToken(live.oauth.accessToken), live.email);
  const conn = connect();
  try {
    conn.query("INSERT OR REPLACE INTO live_account (ts, email) VALUES (?, ?)").run(now, live.email);
  } finally {
    conn.close();
  }

  if (live.oauth.expiresAt <= Date.now()) {
    problem(`the live login (${live.email}) has an expired token; waiting for Claude Code to refresh it`);
    return;
  }
  const res = await fetch(`${ANTHROPIC_UPSTREAM}/api/oauth/usage`, {
    headers: { authorization: `Bearer ${live.oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429) return; // the usage endpoint throttles itself; next minute
  if (!res.ok) {
    problem(`sampling ${live.email} failed: HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return;
  }
  const limits = ((await res.json()) as { limits: Limit[] }).limits;
  if (lastProblem !== null) console.log(`usage poller: sampling ${live.email} again`);
  lastProblem = null;
  const ts = new Date().toISOString();
  const write = connect();
  try {
    const insert = write.query(
      "INSERT OR REPLACE INTO usage_samples (ts, email, kind, scope, percent, resets_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const l of limits) {
      insert.run(ts, live.email, l.kind, l.scope?.model?.display_name ?? "", l.percent_precise ?? l.percent, l.resets_at);
    }
  } finally {
    write.close();
  }
}

export function startUsagePoller(): void {
  if (!existsSync(accountsFile())) {
    console.log(`usage tracking and account switching off: no ${accountsFile()}`);
    return;
  }
  const fail = (what: string) => (exc: unknown): void =>
    console.error(`${what} failed: ${exc instanceof Error ? exc.stack : String(exc)}`);
  const tick = (): void => {
    pollOnce().catch(fail("usage poller tick"));
  };
  const policy = (): void => {
    policyTick().catch(fail("account policy tick"));
  };
  tick();
  setInterval(tick, POLL_INTERVAL_MS);
  setInterval(policy, POLICY_INTERVAL_MS);
}
