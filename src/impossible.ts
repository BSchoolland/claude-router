/**
 * The loud assertion for states that should never occur.
 *
 * A silent fallback hides a broken assumption until a session mysteriously
 * degrades. This does the opposite: it records the violation on the request's
 * wide event (level=error, queryable), logs it loudly, then throws.
 */
import type { WideEvent } from "./wide-event";

export class ImpossibleStateError extends Error {
  readonly details: Record<string, unknown>;

  constructor(reason: string, details?: Record<string, unknown>) {
    super(reason);
    this.name = "ImpossibleStateError";
    this.details = details ?? {};
  }
}

function record(
  event: WideEvent | null,
  reason: string,
  details: Record<string, unknown> | undefined,
  severity: string,
): void {
  console.error("[IMPOSSIBLE]", reason, details ?? {});
  if (event !== null) {
    event.setError("IMPOSSIBLE_STATE", reason);
    event.setBusiness("impossible", { reason, details: details ?? {}, severity });
  }
}

/** Records, logs, then THROWS. Use when continuing would corrupt the request. */
export function impossible(
  event: WideEvent | null,
  reason: string,
  details?: Record<string, unknown>,
): never {
  record(event, reason, details, "critical");
  throw new ImpossibleStateError(reason, details);
}

/**
 * Records and logs, then RETURNS. For the rare path that genuinely must not
 * crash (e.g. accounting inside an already-streaming response) — the choice to
 * continue is explicit and loud, not a hidden swallow.
 */
export function impossibleSoft(
  event: WideEvent | null,
  reason: string,
  details?: Record<string, unknown>,
): void {
  record(event, reason, details, "warning");
}
