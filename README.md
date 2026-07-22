# claude-router

An Anthropic-compatible model router that lets one Claude Code session mix
Anthropic-subscription models with subscription models from other providers —
e.g. run `claude-fable-5` as your main model and spawn `gpt-5.6-sol` subagents,
each billing its own subscription.

```
Claude Code (ccr)
  ANTHROPIC_BASE_URL=http://127.0.0.1:18800
        │
        ▼
  claude-router (:18800)                 one wide event per request → SQLite
        │
        ├── model claude-* ──────────► api.anthropic.com
        │     forwarded byte-for-byte; your subscription OAuth rides along
        │
        └── everything else ─────────► claude-code-proxy (:18765)
              Authorization/x-api-key stripped; the proxy holds its own
              provider OAuth (Codex, Grok, Kimi, Cursor) and translates
```

Why this shape works: Claude Code attaches its own subscription OAuth token to
whatever `ANTHROPIC_BASE_URL` points at (documented gateway behavior), so the
router never needs Anthropic credentials — the Anthropic leg is genuine Claude
Code traffic on a different socket path. Model names are not validated
client-side behind a custom base URL, so `/model gpt-5.6-sol` and
`model: "gpt-5.6-sol"` in subagents/workflows flow through to whichever leg
recognizes them.

## Prerequisites

- [Bun](https://bun.sh) — the router is a single Bun process, no build step.
- [Claude Code](https://claude.com/claude-code) with a Claude subscription
  (the claude-* leg rides your existing login; no API key involved).
- [`claude-code-proxy`](https://github.com/raine/claude-code-proxy) — the
  translation proxy for the non-Anthropic leg. It speaks the Anthropic
  Messages API on one side and provider backends (Codex/ChatGPT, Grok, Kimi,
  Cursor) on the other, holding its own OAuth per provider. Install its binary
  on your PATH (e.g. `~/.local/bin/claude-code-proxy`).
- A subscription for whichever non-Anthropic provider you want (e.g.
  ChatGPT/Codex for gpt-* models).

## Setup

```sh
git clone https://github.com/BSchoolland/claude-router
cd claude-router
bun install
```

One-time login for the codex leg (browser OAuth against your ChatGPT/Codex
subscription):

```sh
claude-code-proxy codex auth login
claude-code-proxy codex auth status   # verify
```

Run both processes:

```sh
bun run start               # router on 127.0.0.1:18800
claude-code-proxy serve     # codex leg on 127.0.0.1:18765
```

Or install both as user services that start at login (the units assume the
repo at `~/Projects/claude-router`, bun at `~/.bun/bin/bun`, and the proxy at
`~/.local/bin/claude-code-proxy` — edit paths if yours differ):

```sh
cp systemd/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now claude-router claude-code-proxy
```

Then launch Claude Code through the router:

```sh
bin/ccr                     # symlink onto your PATH for convenience
```

Inside the session, `/model` lists Anthropic's live models plus the configured
codex-leg models; `/model gpt-5.6-sol` switches to one. Subagents and
workflow agents reach them the same way (`model: "gpt-5.6-sol"`).

If the codex models should be different (another provider through
claude-code-proxy, different IDs), set `CLAUDE_ROUTER_CODEX_MODELS` — the
list is advertised in `/v1/models` and anything non-claude routes there
regardless.

### What ccr does

`bin/ccr` is a thin launcher that:

- refuses to start if the router isn't up — a session silently talking
  straight to Anthropic would look identical until the first non-claude model
  failed;
- sets `ANTHROPIC_BASE_URL` to the router and enables gateway model discovery
  so `/model` shows the merged list;
- sets `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1`. Claude Code gates its
  first-party feature set (1M context, deferred tool loading, cache
  diagnostics) on the base URL host being api.anthropic.com; since the
  claude-* leg is forwarded byte-for-byte, ccr asserts first-party so
  sessions keep it. This flag is **internal and undocumented** — it could
  vanish in any Claude Code update, so ccr greps the installed binary for it
  and refuses to start if it's gone, and the router warns (once per session)
  when the first-party request fingerprint disappears from live traffic.

## Caveats

- `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL` is an internal Claude Code flag,
  not a supported interface. If it disappears, sessions through the router
  degrade to gateway behavior (200k context, eager tool loading) — the guards
  above make that loud instead of silent.
- The non-Anthropic leg uses your provider subscription through
  claude-code-proxy's OAuth, outside that provider's official client. Whether
  that's within your provider's terms is between you and them.
- The router binds 127.0.0.1 only and holds no credentials of its own.

## When it breaks

Every request through the router becomes exactly one row in
`~/.local/share/claude-router/router.db` — completed, failed upstream, died
mid-stream, or hit a router bug. Nothing is sampled and nothing is swallowed.

```sh
bun run events              # last 20 requests, one line each
bun run events --errors     # only failures
bun run events --id <id>    # every field of one event, including the upstream
                            # error body and the routing reason
curl -s localhost:18800/router/status | jq   # config, counts, last error
```

What a row tells you:

- **routing**: the model, which leg it took, and the human-readable reason the
  router chose it — a request on a surprising leg explains itself.
- **stream**: request/response bytes, SSE event count, time-to-first-byte
  (separates "model was slow" from "upstream was dead"), and whether the client
  disconnected mid-stream.
- **error**: code, message, and the first 2KB of any non-2xx upstream body —
  the actual "why" from the other side, not just a status code.
- **sessionId**: Claude Code's session id, the join key back to a session.

Distinct failure signatures:

| Symptom | Row shows |
| --- | --- |
| codex proxy not running | `UPSTREAM_UNREACHABLE` on route `codex-proxy`, 502 |
| codex OAuth expired/missing | `UPSTREAM_401` on route `codex-proxy` + an `auth_helper` marker — the router pops a terminal running the login flow (see below) |
| codex OAuth other 4xx | `UPSTREAM_4xx` on route `codex-proxy`, upstream body captured |
| Anthropic auth/quota problem | `UPSTREAM_4xx` on route `anthropic`, upstream body captured |
| upstream died mid-answer | `UPSTREAM_STREAM_DIED`, byte count shows how far it got |
| user hit Esc / client crashed | `client_disconnect` business marker, level warn |
| router bug | `IMPOSSIBLE_STATE` or a 500 row with the exception |

## Auth helper

A 401 from the codex leg has exactly one fix, so the router applies it: it
opens a terminal running `claude-code-proxy codex auth login` (via
`systemd-run --user`, so the window gets the graphical session environment the
service itself lacks). Debounced to once per 5 minutes — Claude Code retries
401s in bursts. Every launch, suppression, or launch failure is recorded as an
`auth_helper` marker on the event. Disable with `CLAUDE_ROUTER_AUTH_HELPER=0`;
change the command with `CLAUDE_ROUTER_AUTH_HELPER_CMD` (the default opens
kitty — repoint it at your terminal).

## Design decisions

- **Static codex model list** (`CLAUDE_ROUTER_CODEX_MODELS`): the merged
  `/v1/models` is Anthropic's live list plus this config. Deterministic, and
  discovery doesn't change shape when the proxy happens to be down.
- **Anthropic discovery failure propagates verbatim** — a session whose
  discovery breaks sees the real error, not a quietly shorter model picker.
- **No retries in the router.** Claude Code already retries
  (`X-Stainless-Retry-Count`); router retries would multiply them invisibly.
- **`accept-encoding: identity` upstream** so counted bytes are real bytes and
  no content-encoding mismatch can corrupt re-streaming.
- **Credentials are stripped on the codex leg** — the Anthropic OAuth token
  never travels toward a non-Anthropic upstream, even a local one.
- **`ccr` refuses to start when the router is down** rather than letting
  Claude Code fall back to looking-identical direct traffic.

## Config

| Env var | Default | |
| --- | --- | --- |
| `CLAUDE_ROUTER_PORT` | `18800` | listen port |
| `CLAUDE_ROUTER_ANTHROPIC_UPSTREAM` | `https://api.anthropic.com` | claude-* leg |
| `CLAUDE_ROUTER_CODEX_UPSTREAM` | `http://127.0.0.1:18765` | everything-else leg |
| `CLAUDE_ROUTER_CODEX_MODELS` | `gpt-5.6-sol,gpt-5.6-terra,gpt-5.6-luna,gpt-5.5` | advertised in `/v1/models` |
| `CLAUDE_ROUTER_DB` | `~/.local/share/claude-router/router.db` | wide-event store |

## Tests

```sh
bun test        # full pipeline against fake upstreams
bun run typecheck
```
