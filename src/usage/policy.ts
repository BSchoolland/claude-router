/**
 * Dual-wield policy: spend the primary account first, fall back to the other.
 *
 *  - A limit 429 on the primary swaps to the fallback at once (the caller retries).
 *  - Every POLICY_INTERVAL: on the primary, swap to the fallback when its 5h > 80% or
 *    weekly > 95% and the fallback's weekly < 95%; on the fallback, swap back once
 *    the primary has recovered. A parked account is never polled (that would refresh
 *    a login nothing owns), so its meters are judged from the last reading and its
 *    reset times.
 */
import { connect } from "../db";
import { type Account, activate, byRole, loadConfig, readLive } from "./accounts";

export const POLICY_INTERVAL_MS = 10 * 60_000;
const SESSION_MAX = 80;
const WEEKLY_MAX = 95;
/** Don't swap a login Claude Code may be refreshing right now. */
const REFRESH_GUARD_MS = 10 * 60_000;

interface Reading {
  percent: number;
  resetsAt: number | null;
}

function lastReading(email: string, kind: string): Reading | null {
  const conn = connect();
  try {
    const row = conn
      .query("SELECT percent, resets_at FROM usage_samples WHERE email = ? AND kind = ? AND scope = '' ORDER BY ts DESC LIMIT 1")
      .get(email, kind) as { percent: number; resets_at: string | null } | null;
    return row ? { percent: row.percent, resetsAt: row.resets_at ? Date.parse(row.resets_at) : null } : null;
  } finally {
    conn.close();
  }
}

/** The meter as it stands now: the last reading, or 0 once its window has reset. */
function effective(email: string, kind: string): number {
  const r = lastReading(email, kind);
  if (r === null) return 0;
  return r.resetsAt !== null && r.resetsAt <= Date.now() ? 0 : r.percent;
}

function limitedUntil(email: string): number | null {
  const conn = connect();
  try {
    const row = conn.query("SELECT limited_until FROM account_limits WHERE email = ?").get(email) as { limited_until: string } | null;
    return row ? Date.parse(row.limited_until) : null;
  } finally {
    conn.close();
  }
}

function overThresholds(email: string): string | null {
  const s = effective(email, "session");
  const w = effective(email, "weekly_all");
  if (s > SESSION_MAX) return `5h at ${s.toFixed(1)}%`;
  if (w > WEEKLY_MAX) return `weekly at ${w.toFixed(1)}%`;
  return null;
}

let swapping: Promise<unknown> = Promise.resolve();
let holdUntil = 0;

/** Swaps run one at a time: concurrent failovers queue, and each re-reads the live login. */
export function swap(target: Account, reason: string, force: boolean): Promise<boolean> {
  const run = swapping.then(() => swapNow(target, reason, force));
  swapping = run.catch(() => undefined);
  return run;
}

/** A manual swap: the policy leaves it alone for `holdMinutes`. */
export async function manualSwap(target: Account, holdMinutes: number): Promise<void> {
  await swap(target, `manual, held ${holdMinutes} min`, true);
  holdUntil = Date.now() + holdMinutes * 60_000;
}

async function swapNow(target: Account, reason: string, force: boolean): Promise<boolean> {
  const cfg = loadConfig();
  const live = await readLive(cfg);
  if (live.email === target.email) return false;
  if (!force && live.oauth.expiresAt - Date.now() < REFRESH_GUARD_MS) {
    console.log(`account policy: wanted ${target.name} (${reason}) but the live login is due for refresh; next tick`);
    return false;
  }
  const from = await activate(target, cfg);
  const conn = connect();
  try {
    conn.query("INSERT INTO account_switches (ts, from_email, to_email, reason) VALUES (?, ?, ?, ?)")
      .run(new Date().toISOString(), from, target.email, reason);
  } finally {
    conn.close();
  }
  console.warn(`account policy: switched ${from} -> ${target.email}: ${reason}`);
  return true;
}

/** A request on `email` hit a subscription limit. Returns true when the fallback is now live. */
export async function onLimit(email: string, resetEpochSeconds: number | null): Promise<boolean> {
  const cfg = loadConfig();
  const primary = byRole(cfg, "primary");
  const fallback = byRole(cfg, "fallback");
  if (email !== primary.email) return false;
  let untilMs = resetEpochSeconds ? resetEpochSeconds * 1000 : null;
  if (untilMs === null) {
    untilMs = lastReading(email, "session")?.resetsAt ?? lastReading(email, "weekly_all")?.resetsAt ?? null;
    if (untilMs === null) throw new Error(`limit 429 on ${email} carried no reset time and there is no meter reading to take one from`);
    console.warn(`account policy: limit 429 on ${email} had no reset header; treating it as limited until its last known window reset`);
  }
  const until = new Date(untilMs).toISOString();
  const conn = connect();
  try {
    conn.query("INSERT OR REPLACE INTO account_limits (email, limited_until, set_at) VALUES (?, ?, ?)")
      .run(email, until, new Date().toISOString());
  } finally {
    conn.close();
  }
  await swap(fallback, `limit 429 on ${primary.name}, limited until ${until}`, true);
  return (await readLive(cfg)).email === fallback.email;
}

export async function policyTick(): Promise<void> {
  if (Date.now() < holdUntil) return;
  const cfg = loadConfig();
  const primary = byRole(cfg, "primary");
  const fallback = byRole(cfg, "fallback");
  const live = (await readLive(cfg)).email;
  if (live === primary.email) {
    const why = overThresholds(primary.email);
    const fallbackWeekly = effective(fallback.email, "weekly_all");
    if (why && fallbackWeekly < WEEKLY_MAX) await swap(fallback, `${primary.name} ${why}`, false);
    return;
  }
  if (live === fallback.email) {
    const until = limitedUntil(primary.email);
    if (until !== null && until > Date.now()) return;
    if (overThresholds(primary.email) === null) await swap(primary, `${primary.name} recovered`, false);
    return;
  }
  console.error(`account policy: ~/.claude is logged into ${live}, which is neither ${primary.email} nor ${fallback.email}; doing nothing`);
}
