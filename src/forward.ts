/**
 * Byte-faithful request forwarding with full observability.
 *
 * The request body is forwarded exactly as received. Hop-by-hop headers are
 * dropped; `accept-encoding` is pinned to identity so the bytes we count are
 * the bytes that exist and no content-encoding mismatch can arise from fetch's
 * transparent decompression. On non-Anthropic legs, credential headers are
 * stripped: the Anthropic OAuth token never travels toward a non-Anthropic
 * upstream.
 *
 * The response streams through untouched while the wide event accumulates
 * byte counts, SSE event counts, time-to-first-byte, error bodies, and client
 * disconnects. The event persists exactly once, at whichever end the stream
 * meets: completion, upstream failure, or client cancellation.
 */
import { maybeLaunchAuthHelper } from "./auth-helper";
import { ERROR_BODY_CAPTURE_BYTES } from "./config";
import { impossibleSoft } from "./impossible";
import type { RouteDecision } from "./route";
import type { WideEvent } from "./wide-event";

const HOP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "cookie"]);

const RESPONSE_DROP = new Set([
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

export function filterRequestHeaders(headers: Headers, stripAuth: boolean): Headers {
  const out = new Headers();
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (HOP_HEADERS.has(lower)) return;
    if (stripAuth && CREDENTIAL_HEADERS.has(lower)) return;
    out.set(name, value);
  });
  out.set("accept-encoding", "identity");
  return out;
}

function filterResponseHeaders(headers: Headers): Headers {
  const out = new Headers();
  headers.forEach((value, name) => {
    if (RESPONSE_DROP.has(name.toLowerCase())) return;
    out.set(name, value);
  });
  return out;
}

/** Anthropic-shaped error body, so the client renders it like any API error. */
export function anthropicError(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "api_error", message } }),
    { status, headers: { "content-type": "application/json" } },
  );
}

/** Counts SSE `event:` lines across chunk boundaries. */
class SseCounter {
  private tail = "";
  private readonly decoder = new TextDecoder();
  count = 0;

  push(chunk: Uint8Array): void {
    const text = this.tail + this.decoder.decode(chunk, { stream: true });
    const lines = text.split("\n");
    this.tail = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("event:")) this.count += 1;
    }
  }
}

export async function forward(opts: {
  event: WideEvent;
  request: Request;
  body: ArrayBuffer | null;
  decision: RouteDecision;
}): Promise<Response> {
  const { event, request, body, decision } = opts;
  const url = new URL(request.url);
  const target = decision.upstream + url.pathname + url.search;

  const headers = filterRequestHeaders(request.headers, decision.stripAuth);
  if (decision.apiKey !== null) headers.set("x-api-key", decision.apiKey);

  const abort = new AbortController();
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: body === null || body.byteLength === 0 ? undefined : body,
      signal: abort.signal,
      redirect: "manual",
    });
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    event.statusCode = 502;
    event.setError("UPSTREAM_UNREACHABLE", `${target}: ${message}`);
    event.persist();
    return anthropicError(
      502,
      `claude-router: ${decision.route} upstream unreachable (${target}): ${message}`,
    );
  }

  event.statusCode = upstream.status;
  if (upstream.status >= 500) event.escalate("error");
  else if (upstream.status >= 400) event.escalate("warn");
  if (upstream.status >= 400) {
    event.setError(`UPSTREAM_${upstream.status}`, `${decision.route} returned ${upstream.status}`);
  }
  if (upstream.status === 401 && decision.route === "codex-proxy") {
    maybeLaunchAuthHelper(event);
  }

  const responseHeaders = filterResponseHeaders(upstream.headers);
  if (upstream.body === null) {
    event.persist();
    return new Response(null, { status: upstream.status, headers: responseHeaders });
  }

  const isSse = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
  const sse = isSse ? new SseCounter() : null;
  const captureBody = upstream.status >= 400;
  const captureDecoder = captureBody ? new TextDecoder() : null;
  let captured = "";

  const reader = upstream.body.getReader();
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    if (sse !== null) event.stream.sseEvents = sse.count;
    if (captured.length > 0 && event.error !== null) {
      event.error.upstreamBody = captured.slice(0, ERROR_BODY_CAPTURE_BYTES);
    }
    event.persist();
  };

  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (exc) {
        const message = exc instanceof Error ? exc.message : String(exc);
        event.setError("UPSTREAM_STREAM_DIED", `${decision.route} stream died mid-response: ${message}`);
        finish();
        controller.error(exc);
        return;
      }
      if (result.done) {
        finish();
        controller.close();
        return;
      }
      const chunk = result.value;
      if (event.stream.firstByteMs === null) event.stream.firstByteMs = event.elapsedMs();
      event.stream.responseBytes += chunk.byteLength;
      if (sse !== null) sse.push(chunk);
      if (captureDecoder !== null && captured.length < ERROR_BODY_CAPTURE_BYTES) {
        captured += captureDecoder.decode(chunk, { stream: true });
      }
      controller.enqueue(chunk);
    },
    cancel(reason) {
      event.stream.clientDisconnected = true;
      event.escalate("warn");
      event.setBusiness("client_disconnect", {
        message: "client closed the connection mid-response",
        reason: String(reason ?? ""),
      });
      try {
        abort.abort();
      } catch (exc) {
        impossibleSoft(event, "aborting upstream after client disconnect threw", {
          error: String(exc),
        });
      }
      finish();
    },
  });

  return new Response(wrapped, { status: upstream.status, headers: responseHeaders });
}
