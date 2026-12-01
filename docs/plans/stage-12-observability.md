# Plan: Stage 12, observability

**Phase 2, stage 4 of 5.** Branch: `22-stage-12-observability`. Status: all five steps built, plus a sixth that 12.4 turned up (12.6, a proxy fix). 12.1 and 12.2 are tested by you and committed; 12.3, 12.4 and 12.5 are built and committed, and wait for your test runs; 12.6 is built and not committed.

## Goal

Today the server's only window is a stream of plain text lines on stderr. You cannot tell which session a line belongs to, whether an instance is ready for traffic, how many calls fail, or where the time goes in one call. Stopping it cuts every request that is running. Stage 12 makes the server something you can *watch* (structured logs, health, metrics, traces) and something you can *stop cleanly* (graceful shutdown).

## You can do this when it's done

Start the Stage 11 stack and call a tool through the proxy. Then, from the outside:

1. Find every log line of that one call with a single `grep` on its session id, even though it ran on one of two instances.
2. Ask each instance if it is ready (`/readyz`), stop Redis, and watch `/readyz` turn to `503` while `/healthz` stays `200`.
3. Read `/metrics` and see the call counted, with its duration, by tool name.
4. Open the call's trace and see one span for the HTTP request and one for the tool, joined to the caller's trace id.
5. Send `SIGTERM` while a call is running: the call finishes, the instance reports not ready, then exits `0`.

## 1. What is Stage 12?

Observability means you can answer "what is the server doing, and is it healthy?" from the outside, without attaching a debugger. There are four signals, and each answers a different question.

| Signal | Question it answers | Shape | Step |
|---|---|---|---|
| **Logs** | What happened, in order, to this session? | One JSON line per event, with fields (`session`, `req`, `trace_id`) | 12.1 |
| **Health and readiness** | Should traffic be sent here right now? | Two small HTTP endpoints | 12.2 |
| **Metrics** | How often, how fast, how many errors, over time? | Counters and histograms, scraped as text | 12.3 |
| **Traces** | Where did the time go inside one request? | A tree of timed spans with a shared trace id | 12.4 |

The fifth step is not a signal but its partner: **graceful shutdown** (12.5). When an orchestrator stops an instance it sends `SIGTERM`; a server that exits at once cuts live calls, and a server that drains finishes them first.

Key terms:

| Term | Meaning here |
|---|---|
| Structured log | A log line that is data (JSON with named fields), not a sentence you have to parse |
| Request context | The `req`, `session`, `sub` and `trace_id` of the request being handled, carried automatically to every log line it causes |
| Liveness (`/healthz`) | "The process is running and answering." Fails only if the process is stuck. No dependencies checked |
| Readiness (`/readyz`) | "This instance can do useful work now." Fails when the session store is unreachable or the instance is shutting down |
| Cardinality | How many different label values a metric has. Labels such as a session id make millions of series and break the metrics system |
| Span | One timed operation in a trace, with a name, attributes and a parent |
| Drain | Stop taking new work, finish the work in flight, then exit |

## 2. Why is it needed?

| Problem today | What happens | Stage 12 fix |
|---|---|---|
| Logs are plain sentences, none carry a session id | With two instances and many clients, you cannot follow one session. `[mcp-demo] get_weather called with …` does not say whose call it was | Every line has `session`, `req` and `instance` fields (12.1) |
| No health endpoint | An orchestrator cannot tell a stuck process from a healthy one; compose cannot wait for the servers to be ready | `/healthz` and `/readyz` (12.2) |
| Nothing counts anything | "Is it slower than yesterday?" and "how many calls fail?" cannot be answered | A `/metrics` endpoint (12.3) |
| A slow call has no breakdown | You cannot tell whether time went to the weather API, Redis or our code | Traces with a span per request and per tool (12.4) |
| `SIGTERM` exits immediately | A rolling deploy cuts every running call and every open stream | Drain, then exit (12.5) |

**Where it sits in the architecture.** Phase 2 is "make it production-ready". Stages 9 and 10 made the server safe to expose, Stage 11 made it safe to run and scale, **Stage 12 makes it possible to operate** (see it, and stop it cleanly), and Stage 13 ships it. Stage 13's Dockerfile, gateway and rollout assume the health endpoints and the clean shutdown exist.

**What it does not change.** The MCP protocol behaviour, the auth guards, the stores, and what a client sees on `/mcp`. With no new setting turned on, the server logs and behaves as it does now (see "Rollback").

## Starting point (read from the code, not run)

- **Logging.** There is no logger. `http.ts` has 13 `console.*` calls, `create-server.ts` 6 and `auth/middleware.ts` 1 (20 in all; `config.ts` and the issuer CLI print their own startup messages and stay as they are). **12.1 found 6 more that this count missed:** 3 in `review/index.ts`, 1 in `review/helpers/roots.ts` and 2 in the stdio entry `index.ts`. It moved all 26 to the logger. They are plain text beginning `[mcp-demo]`. The per-request line is `METHOD /path status Nms` from a Hono middleware near the top of `http.ts`. The audit log (Stage 10.4, `src/audit.ts`) is already one JSON line per tool call, and it records the tool name only, never arguments.
- **Tool lines log arguments.** `create-server.ts` logs `get_weather called with latitude=…` and `add called with a=…, b=…` on every call. That contradicts the audit rule (names only, because arguments can hold locations or paths). 12.1 deals with it (D2).
- **Health, readiness, metrics:** none. Any path other than `/mcp` and the Stage 9 metadata routes is `404`.
- **Shutdown** (`shutdown()` at the end of `http.ts`): sets a flag, stops the sweeper, calls `httpServer.close()` without waiting for it, closes every session's transport, quits Redis and calls `process.exit(0)`. There is no wait for running requests, no timeout and no second-signal handling. `serve()` from `@hono/node-server` 2.1.5 returns `Server | Http2Server | Http2SecureServer` (its `.d.mts`).
- **Things that read the log text today.** `test/helpers/http-server.ts` waits for `server running on`; `test/redis-sessions.test.ts` expects `session <id> rebuilt from the store`; `docker/kill-test.mjs` counts `server running on` and searches for `session <id> opened` and `session <id> rebuilt from the store`; the 11.4 doc greps `session $SID opened`. A logging change must not break these (D3).
- **Compose.** `docker/compose.scale.yml` has healthchecks on `redis` and `issuer` (`wget` against `/jwks.json`, which works on the Alpine image) and none on `server-a` and `server-b`.
- **SDK.** `@modelcontextprotocol/sdk` 1.32.2. A handler gets the request's `_meta` as `extra._meta` (`shared/protocol.js` sets `_meta: request.params?._meta`), and `create-server.ts` already reads `extra._meta?.progressToken`. The SDK parses `_meta` with `z.looseObject` (`types.js`), which keeps unknown keys, so a `traceparent` key reaches the handler. **Checked in 12.4:** a test sends it with the real MCP client and server, and the tool span's parent is the id it carried.

## The hard part (read this first)

Three of these steps need something to follow a request *through* code that does not know about it: the tool handler never receives the HTTP request, and the SDK calls handlers from its own promise chains.

| Need | Why it is hard |
|---|---|
| A log line inside a tool handler must carry the session id of the call | The handler gets `extra.sessionId`, but `log.info()` calls deep in other modules (store, auth, event store) do not |
| A span for a tool call must be a child of the HTTP request's span, or of the caller's trace | The two run in different layers, and MCP and HTTP trace contexts are independent (the OpenTelemetry MCP conventions say so) |
| Metrics must count tools without letting a client invent labels | A client can send any tool name; an unbounded label set is a denial of service on the metrics system |

The first two use **`AsyncLocalStorage`** (built into Node, `node:async_hooks`): the middleware stores `{ req, session, sub, trace }` for the duration of the request, and everything it awaits can read it. That is the standard answer, but whether the SDK's handler calls stay inside that context for every kind of call (POST, the long-lived GET stream, a rebuilt session) was **unverified**. 12.1 started with a test that proves it before anything depends on it, like the 11.1 spike.

**Spike result (12.1, run against the compiled server).** The context survives the SDK in every case tested:

| Case | What the test saw |
|---|---|
| `tools/call` over POST | The tool's own log line has the call's `session` and the same `req` as the `POST /mcp 200` line and the audit line |
| `initialize` | The `session … opened` line and the request line carry the new id, although it exists only after the SDK handled the request |
| Events stored while a tool runs (`get_weather_batch`) | Every `event stored` line of that call has the call's `session` and `req` |
| The `GET /mcp` replay stream | The `replay requested` line has the session and the GET's own `req`, not the POST's |
| A session rebuilt on a second instance (Redis) | The `rebuilt from the store` line, the tool line and the request line share one `req` and the session |
| A token with `sub` | The `sub` set after the token check appears on the tool line and the request line, and a refused request has none |

Taking the middleware's `runWithContext` out made all 8 real-server tests fail, taking out the session from the header made 5 fail, and taking out `sub` made 1 fail. **Not tested:** lines written from the response-body stream callbacks (`afterBody`, for example `could not save state`) and from `transport.onclose` run when the body is read or the transport closes, which may be outside the request's context. Those lines get their `session` as an explicit field instead of relying on the context.

## Decisions

| # | Decision | Proposal | Status |
|---|---|---|---|
| D1 | Logger | A small `src/log.ts` of our own (levels, fields, text or JSON, request context), no new dependency. The alternative is `pino` 10.4.0 (npm). We already hand-write JSON for the audit log, and the stage is about *which fields* and *where they come from*, not about a logging library | accepted |
| D2 | Tool-argument log lines | Move them from info to `debug` (off by default). They are the only place arguments are logged, and the audit log's rule is "names only" | accepted, changes what the default log shows. **Built in 12.1 for every tool-entry line:** the 5 in `create-server.ts` and the 3 in `review/index.ts` (`get_diff`, `read_file`, `run_checks`), because all print arguments or paths |
| D3 | Log text compatibility | Keep every `msg` exactly as today, including the ids inside it (`session <id> opened`), and add the fields next to it. The text format is `<today's line> key=value …`. The JSON format has `"msg":"session <id> opened"` plus `"session":"<id>"`. The redundancy is deliberate: the three readers in "Starting point" keep working unchanged. The text format prints `[mcp-demo] ` before the message, except for the two start-up lines that never had it | built in 12.1 |
| D4 | Format and level | `LOG_FORMAT=text\|json` (default `text`, so a laptop run looks as today) and `LOG_LEVEL=debug\|info\|warn\|error` (default `info`). Stage 13's container sets `json`. Both are checked at startup like the other settings. `INSTANCE_ID` is 1 to 64 letters, digits, dots, dashes or underscores | built in 12.1 |
| D5 | Request context | `AsyncLocalStorage` (built in, no package). The request log middleware opens it; session open and rebuild fill in `session`; the token check fills in `sub` | built in 12.1, verified (see "The hard part") |
| D6 | Where health and metrics live | A **separate admin listener** on `ADMIN_PORT`, bound to `ADMIN_HOST` (default `127.0.0.1`), off when `ADMIN_PORT` is unset. Not on the MCP port: then the Origin, auth and rate-limit guards and the proxy's `location /` never see `/metrics`, so it cannot be exposed by accident. The cost is one more port. The alternative is the MCP port with the proxy not routing them | accepted, built in 12.2 |
| D7 | Readiness checks | Not shutting down, and the session store answers (Redis `PING` within 1 s, cached 2 s; the memory store is always ok). The issuer is **not** checked: keys are cached, and an issuer outage must not take every instance out of rotation at once | built in 12.2 (the answer names the check, never the error text, which can hold the Redis URL; only a change of state is logged) |
| D8 | Metrics library | `@prometheus-io/client` 0.16.1, the official successor of `prom-client` (npm marks `prom-client` 15.1.3 deprecated: "replaced by @prometheus-io/client"): a pull endpoint needs no collector. The alternative is the OpenTelemetry metrics SDK. Labels are fixed small sets only: `method`, `tool` (known names, else `other`), `status_class`, `outcome`, plus `reason` and `kind` for two small counters. Never a session id or `sub` | built in 12.3; the library changed from the proposed `prom-client`, see the 12.3 notes |
| D9 | Tracing | **Manual spans** with `@opentelemetry/api` 1.10.0, `@opentelemetry/sdk-trace` 3.1.1 and `@opentelemetry/exporter-trace-otlp-http` 0.301.2, exported over OTLP/HTTP, plus `context-async-hooks`, `core` and `resources` 3.1.1 (the plan named `sdk-trace-node` 2.12.0, which npm marks deprecated: "Use @opentelemetry/sdk-trace package"). No auto-instrumentation: it patches modules and our package is ESM (`"type": "module"`), where that needs extra loader setup (from memory, **unverified**). Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and then the API is a no-op | built in 12.4 (six packages, not three; the note about auto-instrumentation is still from memory, not tried) |
| D10 | Span names and attributes | Follow the OpenTelemetry MCP conventions: span `tools/call get_weather` (kind `SERVER`), attributes `mcp.method.name`, `gen_ai.tool.name`, `mcp.session.id`, `error.type`. The parent comes from `params._meta.traceparent` when present (SEP-414), and the HTTP request span is then a **link**; without one, the request span is the parent. Never record `gen_ai.tool.call.arguments` or `.result` (opt-in and sensitive in the spec). These conventions are **Development** status, so names can change; we pin what we used in a comment | built in 12.4; read from `open-telemetry/semantic-conventions-genai` on 2026-11-29, because opentelemetry.io now says the page moved; see the 12.4 notes |
| D11 | Shutdown | On `SIGTERM`/`SIGINT`: readiness goes `503`, stop accepting connections, wait for in-flight requests up to `SHUTDOWN_GRACE_MS` (default 8000), then close live streams and transports, send the spans still waiting, quit Redis and exit. Exit `0` if nothing was cut, `1` if a call was cut at the limit or a second signal came. Session records stay in Redis (as in 11.2). A new request that reaches a connection that was already open after the signal is refused with `503` and `Connection: close` | built in 12.5. Docker's default stop timeout is 10 s (measured: a container that ignores `SIGTERM` took 10.3 s to stop), and the worst-case stop is longer than 8 s, so Compose sets `stop_grace_period: 15s`. See the 12.5 notes for the refusal, the exit codes and the rest |
| D12 | stdio and stateless modes | The logger applies to stdio too (stderr only, so the protocol channel stays clean). Health, metrics, drain and traces are for the HTTP server. Stateless mode gets all of them, minus session fields | proposed; 12.2 part: the admin listener also runs in stateless mode (checked by hand, no automated test) and the stdio server has none, as it has no port |
| D13 | Finding the servers behind the proxy | Keep nginx, but make it resolve the servers' name on every request: both servers share a network alias (`mcp-servers`), `proxy.conf` sets `resolver 127.0.0.11 valid=2s` and uses the name through a variable in `proxy_pass`. The `upstream` block and `max_fails` go. Not chosen: nginx Plus (its `resolve` parameter is paid), a restart of the proxy after every server restart (manual), and replacing nginx (a bigger change than the bug) | built in 12.6, after 12.4 turned the problem up. A server that restarted with a new address was unreachable through the proxy (`502` or `504`, 5 of 5 runs with Jaeger stopped, 1 of 1 again on this config before the fix). Now 16 of 16 kill test runs pass. See the 12.6 notes |

## Steps

**12.1 Structured logs with a session id.**
Add `src/log.ts`: levels, `LOG_FORMAT`, `LOG_LEVEL`, an `instance` field (`INSTANCE_ID` or the hostname, so logs from two instances are told apart), and a request context in `AsyncLocalStorage`. The request middleware creates `req` (a short random id) and the context; session open and rebuild set `session`; the token check sets `sub`. Replace the 20 `console.*` calls in `http.ts`, `create-server.ts` and `auth/middleware.ts` (D3 keeps the text). Move the argument-logging lines to `debug` (D2). Leave the audit log's shape alone (its tests stay), but let it carry `req` and `trace_id` when they exist. Start with the context test from "The hard part".
*Files:* `src/log.ts` (new), `src/http.ts`, `src/create-server.ts`, `src/auth/middleware.ts`, `src/config.ts`, `packages/server/.env.example`, `test/log.test.ts` (new). Built with these as well: `src/audit.ts` (`req` on audit lines), `src/index.ts` (stdio), `src/review/index.ts`, `src/review/helpers/roots.ts` and `test/config.test.ts`.
*Done when:* in JSON mode a tool's log line has the right `session` and `req` (proven for a POST call, a rebuilt session and a `GET` stream); in text mode every existing line still starts with today's text and the 3 readers in "Starting point" pass unchanged; a token never appears in any line; the argument lines are gone at `info` and back at `debug`.

**12.2 Health and readiness.**
Add `src/admin.ts`: a second `serve()` on `ADMIN_PORT`/`ADMIN_HOST` (D6) with `GET /healthz` (always `200` while the process answers) and `GET /readyz` (D7; `503` with a JSON reason otherwise). A `shuttingDown` flag from `http.ts` feeds readiness (12.5 uses it). Add a `healthcheck` to `server-a` and `server-b` in the compose file (`wget` against `/readyz`, as the issuer already does) and make the proxy wait for them.
*Files:* `src/admin.ts` (new), `src/http.ts`, `src/config.ts`, `docker/compose.scale.yml`, `test/admin.test.ts` (new), `.env.example`.
*Done when:* with `SESSION_STORE=redis` and Redis stopped, `/readyz` is `503` and `/healthz` is `200`, and after Redis is back `/readyz` is `200` again; `/healthz` on the MCP port is `404`; with `ADMIN_PORT` unset nothing listens; compose waits for both servers to be healthy.

*Built in 12.2, and how it differs from the text above:*
- `/healthz` stays `200` while shutting down (liveness must not flip during a drain), and the shutting-down check comes first in `/readyz`, so no Redis call is made then.
- `ADMIN_PORT` equal to the MCP port is refused at startup, and a port that is already taken stops the process with a clear line (exit 1) instead of an unhandled error.
- The compose healthcheck uses `start_period: 30s` and `retries: 3`, not 15 retries, so an outage shows after about 6 seconds and not 30. BusyBox `wget` exits 1 on a `503`, which I checked in the `node:24.22.2-alpine` image.
- `INSTANCE_ID` per server is set in the compose file here, as the 12.1 doc promised. A shared environment block is merged into each server's `environment:`, because a service-level `environment:` would otherwise replace the whole shared one.
- Extra test helper: `test/helpers/tcp-forwarder.ts`, a small TCP forwarder, so a test can cut and restore "Redis" for one server without touching the shared Redis.
- The tests wait for the `admin endpoints on` line before probing. The test helper returns when the MCP port is up, and the admin listener reports a moment later, so without it the real-Redis test failed 3 times in about 36 parallel runs.
- *Done when:* each condition above was met: by tests for the 503 and 200 answers, the 404 on the MCP port and no listener without `ADMIN_PORT`; with real Redis for the away-and-back case; and in Docker for the healthchecks and "compose waits for both servers to be healthy" (`up --wait` returned in about 7 seconds with all five healthy).

**12.3 Metrics.**
Add `src/metrics.ts` with a `@prometheus-io/client` registry (D8) and `GET /metrics` on the admin listener. Instruments: requests by `method` and `status_class` with a duration histogram; tool calls by `tool` and `outcome`; sessions active (gauge, from `sessions.size`); session rebuilds; store unavailable errors; `429` rate-limited; `401` and `403` auth refusals; stored and replayed stream events. Plus the library's default process metrics (memory, CPU, event-loop lag). Hook points: the request middleware, the audit wrapper (it already sees every tool call), and the places that already log "rebuilt" and "unavailable".
*Files:* `src/metrics.ts` (new), `src/http.ts`, `src/audit.ts`, `src/admin.ts`, `package.json` (`@prometheus-io/client`), `test/metrics.test.ts` (new).
*Done when:* after a known mix of calls `/metrics` shows matching counts; 50 calls with 50 different made-up tool names add one series (`other`), not 50; no label holds a session id or `sub`; `/metrics` is not reachable on the MCP port.

*Built in 12.3, and how it differs from the text above:*
- **The library is `@prometheus-io/client`, not `prom-client` (D8).** `pnpm add prom-client@15.1.3` printed `deprecated`, and `npm view` says "prom-client has been replaced by @prometheus-io/client". The successor is published from the Prometheus org (`prometheus/client_js`), and its README says "This package was previously published as `prom-client`". I unpacked both tarballs and compared them: the same files, the same classes (`Registry`, `Counter`, `Gauge`, `Histogram`, `collectDefaultMetrics`) and the same `await registry.metrics()`, with only additive differences in the type definitions. The cost: it is 0.16.1 (pre-1.0), first published 2026-08-21, and needs Node 22, 24 or 26 and up. CI pins 24.22.2, so that is fine here.
- **`src/audit.ts` is not changed.** Tool calls are counted by the sink `http.ts` passes to the audit wrapper, which already sees every call that reaches a handler.
- **One more refusal reason.** `mcp_refusals_total` has `unauthorized` (401), `forbidden` (403), `too_large` (413) and `rate_limited` (429). It is derived from the status code in the request middleware, so a `403` covers a foreign Origin, an insufficient scope and a session that belongs to another caller.
- **The `tool` label is an allow-list in code** (`KNOWN_TOOLS`), not read from the server. A test lists the tools over `tools/list` and fails if the list and the allow-list differ, so a new tool cannot silently become `other`.
- **Fixed sets start at 0** (refusals, stream events, and every tool and outcome), so a graph shows "none yet" and `rate()` works from the first event. This also means 50 made-up tool names add no series at all, which is stronger than the plan's "one series".
- **With auth on, a made-up tool name never reaches the counter.** The scope guard needs a scope called `tool:<name>` for an unknown name, which nobody has, so it is refused with `403` before any handler runs.
- **The admin log line** now reads `admin endpoints on http://127.0.0.1:4771 (/healthz, /readyz, /metrics)`.

**12.4 OpenTelemetry traces.**
Add `src/tracing.ts`: start the SDK when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (validated in `config.ts`), otherwise leave the no-op API. A middleware span per HTTP request (parent from the `traceparent` header), and a span per `tools/call` made where the audit wrapper already wraps the handler (D10; parent from `params._meta.traceparent` when present). Put `trace_id` and `span_id` on every log line inside a span. First, a check that a custom `_meta` key (`traceparent`) reaches `extra._meta`; the schema should keep it (see "Starting point"), but it has not been run.
*Files:* `src/tracing.ts` (new), `src/http.ts`, `src/audit.ts`, `src/log.ts`, `src/config.ts`, `package.json` (3 packages), `test/tracing.test.ts` (new, with the SDK's in-memory exporter), a trace backend for the compose stack (to choose in this step).
*Done when:* a `tools/call` makes a `SERVER` span named `tools/call <tool>` with the D10 attributes; a `traceparent` in `_meta` becomes its parent; the log line for the call has the same `trace_id`; no argument or result is in any attribute; with the endpoint unset, no SDK is created.

*Built in 12.4, and how it differs from the text above:*
- **Six packages, not three (D9).** `@opentelemetry/sdk-trace-node` 2.12.0 is marked deprecated on npm ("Use @opentelemetry/sdk-trace package"), and the exporter itself depends on `@opentelemetry/sdk-trace` 3.1.1, so that is used. It has no Node-specific set-up, so the context manager (`context-async-hooks`), the propagator (`core`) and the resource (`resources`) come from sibling packages. All need Node 22.15 or newer. Versions come from `npm view` on 2026-11-29, installed at exact versions.
- **The conventions moved (D10).** opentelemetry.io now says "Moved: Generative AI semantic conventions". They are in `open-telemetry/semantic-conventions-genai` (`model/mcp/spans.yaml`, `common.yaml`, `docs/gen-ai/mcp.md`). Read there on 2026-11-29: span type `mcp.server`, kind `server`, name `{mcp.method.name} {target}`, status `development`. The context in `params._meta` is the parent and the ambient context is attached as a link, so the code does that, and uses the request span as the parent only when `_meta` has no valid context.
- **The `_meta` question is answered.** `params._meta.traceparent` reaches the handler through the SDK (an in-process test sends it with the real client and checks the span's parent).
- **Names are from an allow-list.** The tool name is in the span name and in `gen_ai.tool.name` only for the tools in `KNOWN_TOOLS` (the 12.3 list), so a caller cannot create unbounded span names. An unknown name gives a span named `tools/call`.
- **Errors.** A tool that reports `isError` is `error.type=tool_error`. Codes the conventions call the caller's fault (`-32700`, `-32600`, `-32601`, `-32602`, `-32002`) are recorded as `rpc.status_code` but are not errors. The status has no description, and no exception is recorded, because an error text can carry what the caller sent.
- **Extra attributes and settings.** `gen_ai.operation.name` and `jsonrpc.request.id` (recommended by the conventions), and the settings `OTEL_SERVICE_NAME` and `OTEL_BSP_SCHEDULE_DELAY`. The endpoint must not hold a user name or password.
- **`audit.ts` and `log.ts` changed as planned.** The audit line gains `trace_id`, and the logger adds `trace_id` and `span_id` inside a span. A new `detached` field on a log call leaves out the request context and the trace ids, for background work. Docker showed it was needed: an export failure was reported with the ids of an unrelated request.
- **The flush on stop moved here from 12.5.** `shutdown()` waits up to 3 seconds for the tracer to send its batch. 12.5 will fold it into the drain.
- **The trace backend is Jaeger v2** (`jaegertracing/jaeger:2.23.0`, about 55 MB, image tag checked on Docker Hub). It is in an overlay, `docker/compose.tracing.yml`, so the plain stack and the kill test are unchanged. Jaeger's API is under `/api/v3`; `/api/traces` is 404 in this version.
- *Done when:* each condition above was met. A `tools/call` makes a `SERVER` span named `tools/call <tool>` with the D10 attributes (tests, and Jaeger in Docker); a `traceparent` in `_meta` becomes its parent (tests, and Jaeger); the log lines and the audit line have the same `trace_id` as the span (tests, and a comparison of Docker log lines with Jaeger's span ids); no argument or result is in any attribute (tests, which look for the argument values in everything the collector received); with the endpoint unset no SDK is created and no line has an id (tests).

**12.5 Graceful shutdown.**
Rewrite `shutdown()` (D11): count in-flight requests in the middleware; on the signal set `shuttingDown`, stop accepting, wait for the count to reach zero or `SHUTDOWN_GRACE_MS`, then close streams and transports, flush the tracer, quit Redis and exit. A second signal exits `1`. Keep the records in Redis. `serve()` returns a union that includes HTTP/2 types, so the connection-closing methods need a type narrow; their behaviour is **unverified** until this step.
*Files:* `src/http.ts`, `src/tracing.ts`, `src/admin.ts`, `src/config.ts`, `test/shutdown.test.ts` (new), `.env.example`. A running call to drain needs a controllable slow tool or delay; whether to add a test-only hook is open.
*Done when:* `SIGTERM` during a running call lets it return `200`, then the process exits `0` inside the grace; `/readyz` is `503` as soon as the signal arrives; a held-open stream is closed at the grace limit; a second signal exits `1`; the 11.4 kill test (which uses `docker compose stop`) still passes.

*Built in 12.5, and how it differs from the text above:*
- **No test-only hook in the server.** The open question is answered: the slow call comes from the test's own stand-in for the weather API (`delayMs` in `test/helpers/stub-weather.ts`), and `compose.scale.yml` passes `OPEN_METEO_URL` through, so a Docker test can point the servers at a slow stand-in on the host.
- **The type narrow was needed, and it works.** `serve()` returns `Server | Http2Server | Http2SecureServer` (read in `@hono/node-server`'s `index.d.mts`). `closeIdleConnections` and `closeAllConnections` are on `http.Server` (read in `@types/node`'s `http.d.ts`), not on the HTTP/2 classes, so `src/drain.ts` looks for them and skips them when they are missing. A test with `http2.createServer()` shows it does not throw.
- **What `server.close()` does on Node 24.22.2** (a throwaway script, then the real server): a new connection is refused, a call already running finishes in full, and its keep-alive socket then stays open until the client closes it or the 5 s keep-alive timer does. So the drain closes idle sockets itself, every 50 ms, instead of waiting for that timer.
- **"In flight" means "the response is not over".** The middleware counts a request until the last byte of its body, because an answer that streams (progress, then the result) is over only then. The standing `GET /mcp` stream is not counted: it ends only when someone ends it, so counting it would make every shutdown wait the whole grace period. It is closed after the drain, with the transports.
- **Refusal after the signal (an addition to D11).** A request that arrives after the signal, on a connection that was already open, gets `503`, `Retry-After: 1` and `Connection: close`. A refused call can be retried on another instance with nothing lost, while a call cut half-way may have done part of its work. With nginx in front this path is rare: nginx opens a new connection for each request, and the closed listener refuses it, so nginx tries the other instance.
- **Exit codes.** `0` when nothing was cut, `1` when a call was cut at the limit or a second signal came. `SHUTDOWN_GRACE_MS=0` means "do not wait", so a call that is running is cut and the exit code is `1`; Stage 11's fast exit was `0` in that case. The rollback sentence below says so.
- **Files.** `src/drain.ts` is new (a request counter and the socket closing, testable without a server). `src/tracing.ts` and `src/admin.ts` did not change: the flush call stays where 12.4 put it and now runs after the drain, and `admin.ts` already read `isShuttingDown` from 12.2. New: `docker/drain-test.mjs`. Changed: `docker/compose.scale.yml` (`stop_grace_period: 15s` and `OPEN_METEO_URL`), `src/http.ts`, `src/config.ts`, `.env.example`, and the test helpers.
- **The stop timeout.** The slowest stop is the 8 s grace, plus up to 2 s to close the transports, 1.5 s for the sockets and 3 s for the trace flush: 14.5 s. Docker waits 10 s by default and then sends `SIGKILL`, so the scale stack sets `stop_grace_period: 15s`.
- *Done when:* each condition above was met. `SIGTERM` during a running call lets it finish and the process exits `0` (tests, and Docker: a 4 s call, `docker stop` took 3.9 s); `/readyz` is `503` as soon as the signal arrives (tests, and inside the container in Docker); a call that outlasts the limit is cut and the exit code is `1`; a standing `GET` stream does not hold the drain and is closed after it (a test); a second signal exits `1` at once (a test, and by hand); the 11.4 kill test still passes. One condition changed: the held-open stream is closed after the drain, not "at the grace limit", because it is not counted as a call.

**12.6 The proxy finds the servers by name on every request.** (Added after 12.5. It was not in the first plan.)
12.4 showed that nginx looked up `server-a` and `server-b` once, at startup, and kept the addresses. A server that restarted with a different address was then unreachable through the proxy. The fix is D13.
*Files:* `docker/proxy.conf`, `docker/compose.scale.yml`, `docker/kill-test.mjs`. No server code and no new `pnpm test` test: the check needs Docker.
*Done when:* the kill test passes with Jaeger stopped, which failed before; it passes back to back with no wait after the restart; the proxy still sends to both servers; both servers' addresses are returned by the shared name.

*Built in 12.6:*
- **The failure was reproduced first,** on the unchanged config: Jaeger up and then stopped, then the kill test: `FAIL ... HTTP 504`.
- **After the change:** `nginx -t` accepts the file, a lookup of `mcp-servers` from inside the proxy returns both servers, and the kill test passed 16 of 16 runs (12 with Jaeger stopped, 4 on the plain stack; 12 of the 16 without the 6-second wait).
- **The spread is random, not strict alternation:** 8 and 2 over 10 requests, 32 and 28 over 60. Not checked: how nginx picks between the addresses.
- **`max_fails` went with the `upstream` block.** It has no meaning without one. A stopped server leaves Docker's DNS, and a request that still reaches its old address is retried on the other server.

Then the branch doc (ending with **Try it end to end** and a **Test it yourself** subsection under every step, per `constitution/planning.md`), a **New packages** table (`@prometheus-io/client` and the OpenTelemetry packages), the README row and the roadmap page.

## 3. How do we implement it?

### Architecture, today and after

```mermaid
flowchart LR
  subgraph today[Today]
    T1[Client] --> TS[Server: /mcp]
    TS --> TL[plain text on stderr]
  end
  subgraph after[After Stage 12]
    C[Client] --> PX[Proxy] --> S[Server: /mcp port]
    S --> L[JSON logs with session, req, trace_id]
    S --> TR[Spans to a trace backend, if configured]
    O[Orchestrator or you] --> AD[Admin port: /healthz /readyz /metrics]
    AD --- S
  end
```

The admin port is a second listener inside the same process. It reads the same state (shutting down, store reachable, metrics registry) but never shares the guards or the proxy route of `/mcp`.

### What one request does after Stage 12

```mermaid
flowchart TD
  Q[POST /mcp] --> M[Middleware: make req id, open request context, start HTTP span, count in-flight]
  M --> G[Guards: Origin, size, token, scope, rate limit]
  G --> H[Session handling: open, find, or rebuild]
  H --> TC[tools/call wrapper: tool span, audit line, metric]
  TC --> TOOL[The tool runs]
  TOOL --> R[Response]
  R --> E[Middleware end: status log line, duration metric, end span, in-flight minus one]
  G -. each refusal .-> CNT[count 401, 403, 429]
  H -. rebuild or store error .-> CNT2[count and log with session]
```

Each box that logs reads the request context, so none of them is passed a session id by hand.

### A log line, today and after

Today:

```
[mcp-demo] session 3f1c9a opened (1 active)
```

After, with `LOG_FORMAT=json`:

```json
{"time":"2026-11-22T09:14:02.118Z","level":"info","instance":"server-a","req":"r7k2","session":"3f1c9a","sub":"alice","msg":"session 3f1c9a opened (1 active)"}
```

After, with `LOG_FORMAT=text` (the default): the same text as today followed by `req=r7k2 session=3f1c9a instance=server-a`. Following one session across two instances becomes `docker compose logs server-a server-b | grep 3f1c9a`.

### Health and readiness

```mermaid
flowchart LR
  P[Orchestrator probe] --> HZ["GET /healthz"]
  P --> RZ["GET /readyz"]
  HZ --> OK1[200 while the process answers]
  RZ --> SD{shutting down?}
  SD -- yes --> NO[503 draining]
  SD -- no --> ST{store answers?}
  ST -- no --> NO2[503 store unavailable]
  ST -- yes --> OK2[200 ready]
```

Why two endpoints: if liveness checked Redis, a Redis outage would make the orchestrator *restart* every healthy server, which does not help and makes it worse. Liveness answers "restart me?", readiness answers "send me traffic?".

### Shutdown, step by step

```mermaid
sequenceDiagram
  participant O as Orchestrator
  participant S as Server instance
  participant C as Client with a call running
  participant R as Redis
  O->>S: SIGTERM
  S->>S: shuttingDown = true, /readyz now 503
  S->>S: stop accepting new connections
  Note over S,C: wait for in-flight requests, up to SHUTDOWN_GRACE_MS
  S-->>C: the running call finishes, 200
  S->>S: close live streams and transports
  S->>S: flush traces
  S->>R: QUIT (session records stay in Redis)
  S-->>O: exit 0
  Note over O: a second signal, or the grace limit, exits 1
```

With the Stage 11 proxy, a stopped instance is skipped after its first failed connection (passive health only; open-source nginx has no active health checks), so `/readyz` helps compose and an orchestrator, not the proxy itself.

### Components and files

| Component | New or changed | Job |
|---|---|---|
| `src/log.ts` | new in 12.1 | Levels, text and JSON output, request context in `AsyncLocalStorage` |
| `src/admin.ts` | new in 12.2 | Second listener: `/healthz`, `/readyz`, `/metrics` |
| `src/metrics.ts` | new in 12.3 | `@prometheus-io/client` registry and the instruments |
| `src/tracing.ts` | new in 12.4 | Start the SDK when configured; `traceRequest` and `traceToolCall` make the two spans and read `traceparent` |
| `src/http.ts` | all steps | Request context, in-flight count, hooks for metrics and spans, the new `shutdown()` |
| `src/audit.ts` | 12.1, 12.3, 12.4 | Already wraps every `tools/call`: carries `req` and `trace_id`, records the metric and the tool span |
| `src/config.ts` | all steps | `LOG_FORMAT`, `LOG_LEVEL`, `INSTANCE_ID`, `ADMIN_PORT`, `ADMIN_HOST`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `SHUTDOWN_GRACE_MS`, validated at startup like the rest |
| `docker/compose.scale.yml` | 12.2, 12.5, 12.6 | Server healthchecks and `INSTANCE_ID`; `stop_grace_period` and `OPEN_METEO_URL`; the `mcp-servers` network alias |
| `docker/proxy.conf` | 12.6 | The servers are found by name on every request (`resolver`, a variable in `proxy_pass`), not once at startup |
| `docker/kill-test.mjs` | 12.6 | The 6-second wait after the restart is gone |
| `docker/compose.tracing.yml` | new in 12.4 | An overlay: Jaeger, and the OTLP settings for both servers |

### Dependencies

| Dependency | Needed for | Status |
|---|---|---|
| `AsyncLocalStorage` (`node:async_hooks`) | request context (D5) | built into Node, no package; behaviour with the SDK not verified |
| `@prometheus-io/client` | metrics (D8) | 0.16.1, installed and used in 12.3 (engines `^22 \|\| ^24 \|\| >=26`). It replaces `prom-client`, which npm marks deprecated |
| `@opentelemetry/api` | spans (D9) | 1.10.0, installed and used in 12.4 |
| `@opentelemetry/sdk-trace` | span processing (D9) | 3.1.1, installed in 12.4. It replaces `sdk-trace-node`, which npm marks deprecated |
| `@opentelemetry/exporter-trace-otlp-http` | sending spans (D9) | 0.301.2 (a 0.x version, pinned exactly), `engines.node` `>=22.15.0`, installed in 12.4 |
| `@opentelemetry/context-async-hooks`, `core`, `resources` | the active span across awaits, `traceparent`, the service name (D9) | 3.1.1 each, installed in 12.4 (the plan did not list them) |
| A trace backend for compose | seeing traces (12.4) | Jaeger v2, `jaegertracing/jaeger:2.23.0` (about 55 MB), in `docker/compose.tracing.yml`. Its OTLP/HTTP receiver on 4318 and its API under `/api/v3` were checked by running it |
| Node version | the exporter's `engines` | CI pins 24.22.2 and the default here is 22.23.4, both above 22.15.0. The repo sets no `engines` field |

Versions above came from `npm view` on 2026-11-22 and again on 2026-11-29 for the OpenTelemetry packages, and the MCP conventions from `open-telemetry/semantic-conventions-genai` on 2026-11-29. The packages of 12.1 to 12.4 are installed. Each package is explained in the branch doc's **New packages** table in the step that adds it.

## 4. How do we integrate it without breaking what exists?

| Existing piece | Effect of Stage 12 | How it stays safe |
|---|---|---|
| Log text readers (`http-server.ts` helper, `redis-sessions.test.ts`, `kill-test.mjs`, 11.4 doc greps) | `msg` text is unchanged (D3) | Their tests run unchanged in 12.1; a break means the step is not done |
| Audit log (10.4) | Same shape; may gain `req` and `trace_id` | `audit.test.ts` keeps passing; new fields are optional |
| Auth, scopes, Origin, size and rate guards (9, 10) | Unchanged; each refusal is counted and logged | The admin listener is a separate app, so it never passes through them and they never see it |
| Session store and rebuild (11) | `/readyz` pings the store; rebuilds and store errors are counted | No change to what is stored or replayed |
| Event store (11.3) | Stored and replayed counts become metrics | The `log` callback that already exists for `EVENT_STORE_DEBUG` stays |
| `shutdown()` (today: fast exit) | Becomes a drain with a limit | The kill test and the "SIGTERM keeps records" behaviour are re-run; a stuck stream cannot block forever because of the grace limit |
| Compose stack (11.4) | Servers get healthchecks; a trace backend is added | The kill test does not depend on either |
| Stateless mode and stdio | Logger only for stdio; stateless gets the rest (D12) | Their tests are unchanged |

**Order of work keeps the server shippable at every step.** 12.1 changes no output at the default settings except the moved argument lines (D2). 12.2 and 12.3 add a listener that is off unless `ADMIN_PORT` is set. 12.4 is off unless the OTLP endpoint is set. 12.5 is the only step that changes default runtime behaviour (how `SIGTERM` ends), and it is bounded by the grace limit.

**Rollback.** Leave `LOG_FORMAT`, `ADMIN_PORT` and `OTEL_EXPORTER_OTLP_ENDPOINT` unset and the server logs and serves as in Stage 11. Set `SHUTDOWN_GRACE_MS=0` to stop waiting for running calls, as in Stage 11 (a call that is running is then cut, and the exit code is `1` where Stage 11's was `0`).

### Testing strategy

| Level | What | How |
|---|---|---|
| Spike | Request context survives the SDK for POST, a rebuilt session and the `GET` stream | A throwaway test first (12.1), result written in this plan |
| Unit | Log levels, both formats, field order, context lookups; the readiness decision table; metric label bounds | Plain Vitest tests, no server |
| Integration | Real compiled server: a tool call's log line has the right `session` and `req`; `/readyz` follows Redis; `/metrics` counts match | The existing `http-server.ts` helper, Redis tests only when `REDIS_URL` is set |
| Compatibility | The log text readers still pass | The existing tests, unchanged, are the check |
| Security | No token, `sub` secret, argument or result in a log line, metric label or span; `/metrics` unreachable on the MCP port; `ADMIN_HOST` defaults to loopback | Search captured output for a known token and known arguments |
| Tracing | Span name, kind, attributes, parent from `_meta` and from the HTTP header | The SDK's in-memory exporter |
| Shutdown | Drain finishes a running call, held stream closed at the limit, second signal exits `1`, exit codes | Spawn the server, send signals |
| Mutation | Remove the context, the label allow-list, the readiness store check, the in-flight wait | The matching test must fail, then restore |
| Compose | Healthchecks gate the proxy; the kill test still passes; one trace seen end to end | By hand with Docker, as in 11.4 |

CI runs `pnpm test` as before; Docker steps stay by hand (no Docker in CI today).

### Practical example, from clean start

1. `docker compose -f docker/compose.scale.yml up -d --wait` starts the stack; the servers are now waited for by their healthchecks.
2. Open a session and call a tool through `localhost:4790`, as in the 11.4 steps.
3. `docker compose -f docker/compose.scale.yml logs server-a server-b | grep <session id>` shows every line of that session, from whichever instance, each with `session`, `req` and `instance`.
4. Read `/metrics` on an instance's admin port from inside its container; the call is counted under its tool name.
5. Stop Redis: `/readyz` becomes `503`, `/healthz` stays `200`. Start it: `/readyz` is `200` again.
6. Start a slow call, then `docker compose stop server-a`: the call finishes, the log shows the drain, the container exits `0`.

This is the shape of the Stage 12 end-to-end steps. Steps 1 to 5 are covered by the test steps of 12.1 to 12.4, and step 6 by `docker/drain-test.mjs` (12.5), which supplies the slow call from a stand-in for the weather API.

## Behaviour table (the proof)

| Situation | Answer |
|---|---|
| A tool call, `LOG_FORMAT=json` | Every line it causes has the same `req` and the call's `session` |
| Two instances, grep one session id | Lines from whichever instance served it, each with its `instance` |
| Default settings, laptop run | Lines look as today, plus a short `key=value` tail; no listener but `/mcp` |
| `GET /healthz` with the store down | `200` (the process is fine; restarting it would not help) |
| `GET /readyz` with the store down, or while shutting down | `503` with a reason |
| `GET /readyz` on the MCP port | `404` |
| A client sends 50 different made-up tool names | Metrics get one extra series, `other` |
| A `tools/call` with `traceparent` in `_meta` | Its span has that trace id; the log line has the same `trace_id` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` unset | No SDK is created; spans are no-ops |
| `SIGTERM` while a call is running | The call returns `200`, then the process exits `0` within the grace |
| `SIGTERM` while a standing `GET /mcp` stream is open | It does not hold the drain: it is closed once the running calls are done, then exit |
| `SIGTERM` while a call outlasts `SHUTDOWN_GRACE_MS` | The call is cut at the limit and the exit code is `1` |
| A request on an already-open connection after the signal | `503` with `Retry-After: 1` and `Connection: close` |
| A second signal during the drain | Exit `1` immediately |
| `LOG_LEVEL=warn` | `info` lines and `debug` lines are not printed |

## Risks

- **Context may be lost inside the SDK.** If its handler calls run outside the request's `AsyncLocalStorage` context for some call types, lines would have no `session`. That is why 12.1 starts with a test, and the fallback is to pass `extra.sessionId` explicitly in the handlers (the audit wrapper already does).
- **Log text is an interface.** Three readers and the docs match exact lines. D3 protects them; any step that edits a message must update its readers in the same commit.
- **Cardinality.** One label built from client input (a tool name, a session id, a `sub`) can create unbounded series. D8's allow-list and the test with 50 made-up names are the guard.
- **`/metrics` leaks information** (names, counts, process details). D6 keeps it off the MCP port and on loopback by default; exposing it is a deliberate act in Stage 13.
- **Readiness can flap or hammer Redis.** Hence the 1 s timeout and 2 s cache (D7).
- **The OpenTelemetry MCP conventions are in Development status.** Attribute and metric names may change; the plan pins what it used.
- **The exporter packages are 0.x** (`0.301.2`), so their API can change between minor versions. Pin exact versions when installing.
- **ESM and auto-instrumentation.** Avoided on purpose (D9), but it means no automatic spans for outgoing `fetch` calls to the weather API or Redis commands. They would need manual spans, which is optional work.
- **`serve()` returns a union type.** The connection-closing calls need narrowing, and HTTP/2 servers lack some of them. Verified in 12.5: `drain.ts` looks for the methods, and a test with an HTTP/2 server shows it does not throw. The HTTP/2 case was not run for real, since this server only speaks HTTP/1.1.
- **Drain versus the proxy.** Open-source nginx cannot read `/readyz`, so a draining instance is only skipped after it refuses a connection. Clients with a call mid-flight on the dying instance still lose it if the grace runs out. Resumable streams (11.3) only replay what was stored.
- **Per-instance everything.** Logs, metrics and rate limits are per instance (as D5 of Stage 11 says for limits). Totals need a scraper that sums instances; we do not run one.
- **Tool argument logs.** Moving them to `debug` (D2) changes what a default run prints; some will miss them.
- **Library details were unverified until each step built them.** The notes under each step say what was found: `AsyncLocalStorage` with the SDK (12.1), the metrics library (12.3), the OpenTelemetry packages (12.4) and the shutdown calls (12.5).

## Out of scope

Collecting and storing logs (Loki, ELK), dashboards and alert rules, running a Prometheus or Grafana server, the OpenTelemetry metrics and logs signals, auto-instrumentation, sampling policy beyond the SDK default, spans for Redis and the weather API (possible later), Redis's own metrics, and everything in Stage 13 (Dockerfile, TLS, the gateway, the deploy pipeline).
