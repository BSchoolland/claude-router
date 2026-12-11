/**
 * Entry point: bind the handler to a port and announce the full configuration,
 * so the first lines of any log answer "what was this router actually doing".
 */
import { ANTHROPIC_UPSTREAM, CODEX_MODELS, CODEX_UPSTREAM, PORT, dbPath } from "./config";
import { handle } from "./server";
import { startUsagePoller } from "./usage/poller";

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  fetch: handle,
  // Streams can legitimately idle (long thinking pauses); never cut them.
  idleTimeout: 0,
});

console.log(`claude-router listening on http://127.0.0.1:${server.port}`);
console.log(`  anthropic upstream: ${ANTHROPIC_UPSTREAM} (claude-* models, auth passthrough)`);
console.log(`  codex upstream:     ${CODEX_UPSTREAM} (everything else, credentials stripped)`);
console.log(`  codex models:       ${CODEX_MODELS.join(", ")}`);
console.log(`  events db:          ${dbPath()}`);

startUsagePoller();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`${signal} received, shutting down`);
    server.stop();
    process.exit(0);
  });
}
