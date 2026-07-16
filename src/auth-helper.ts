/**
 * Self-healing for the one failure with a known fix: a 401 from the codex leg
 * means "run `claude-code-proxy codex auth login`", so open a terminal that
 * does exactly that instead of leaving a dead error in the session.
 *
 * Debounced hard: Claude Code retries 401s aggressively (six requests in
 * seconds), and one expired token must produce one window. Every launch and
 * every suppression lands on the wide event, so the ledger shows the helper
 * fired — or why it didn't.
 */
import { authHelperCmd, authHelperEnabled } from "./config";
import type { WideEvent } from "./wide-event";

const COOLDOWN_MS = 5 * 60 * 1000;
let lastLaunchAt = 0;

export type Launcher = (cmd: string) => void;

/**
 * Launch through the systemd user manager: the transient unit inherits the
 * graphical session environment (DISPLAY/WAYLAND_DISPLAY), which this service
 * does not reliably have — it starts before the desktop imports those vars.
 */
const launchViaUserManager: Launcher = (cmd) => {
  Bun.spawn(["systemd-run", "--user", "--collect", "--", "sh", "-c", cmd], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
};

export function maybeLaunchAuthHelper(
  event: WideEvent,
  launcher: Launcher = launchViaUserManager,
): void {
  if (!authHelperEnabled()) {
    event.setBusiness("auth_helper", {
      message: "codex 401; login helper disabled (CLAUDE_ROUTER_AUTH_HELPER=0)",
    });
    return;
  }
  const now = Date.now();
  if (now - lastLaunchAt < COOLDOWN_MS) {
    event.setBusiness("auth_helper", {
      message: "codex 401; login helper suppressed (launched recently)",
      suppressed: true,
    });
    return;
  }
  lastLaunchAt = now;
  try {
    launcher(authHelperCmd());
  } catch (exc) {
    lastLaunchAt = 0;
    event.setBusiness("auth_helper", {
      message: `codex 401; login helper FAILED to launch: ${String(exc).slice(0, 200)}`,
      failed: true,
    });
    console.error("[auth-helper] failed to launch login terminal:", exc);
    return;
  }
  event.setBusiness("auth_helper", {
    message: "codex 401 - opened a terminal running `claude-code-proxy codex auth login`",
  });
  console.error("[auth-helper] codex leg returned 401 - opened login terminal");
}

export function resetAuthHelperForTests(): void {
  lastLaunchAt = 0;
}
