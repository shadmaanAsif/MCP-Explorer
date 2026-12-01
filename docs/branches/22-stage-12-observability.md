# #22 — Stage 12: observability (`22-stage-12-observability`)

**Status:** in progress. Steps 12.1 and 12.2 are built, tested by you, committed and pushed. Steps 12.3, 12.4 and 12.5 are built and committed, and wait for your test runs (see their "Test it yourself" sections). Step 12.6, a fix to the proxy that 12.4 turned up, is built and tested by me and not committed; it waits for your run too. Plan: [docs/plans/stage-12-observability.md](../plans/stage-12-observability.md).

Stage 12 makes the server something you can **watch** (logs, health, metrics, traces) and something you can **stop cleanly**. Today its only window is plain text on stderr, with nothing that says which session a line belongs to.

## Steps at a glance

| Step | What it builds | Status |
|---|---|---|
| 12.1 | Structured logs: every line carries `req`, `session`, `sub` and `instance` | Built and tested by you; committed and pushed |
| 12.2 | `/healthz` and `/readyz` on an admin port, compose healthchecks | Built; 342 passed and 22 skipped without Redis, 364 of 364 with Redis; tested by you |
| 12.3 | `/metrics` with a fixed set of labels | Built; waiting for your test run |
| 12.4 | OpenTelemetry traces | Built; 399 passed and 24 skipped without Redis, 423 of 423 with Redis; waiting for your test run |
| 12.5 | Graceful shutdown | Built; 420 passed and 24 skipped without Redis, 444 of 444 with Redis; waiting for your test run |
| 12.6 | The proxy finds the servers by name on every request (a fix found in 12.4) | Built; Docker only, no change to the server code; kill test 16 of 16 runs after the fix (it failed on the old config); waiting for your test run |

## 12.1 Structured logs with a session id

### What

- **`src/log.ts` (new):** one logger for the whole server. It has four levels (`debug`, `info`, `warn`, `error`), two formats (`text`, `json`) and a **request context**.
- **Three settings**, checked at startup like the others in `config.ts`:
  - `LOG_FORMAT` is `text` (default) or `json`.
  - `LOG_LEVEL` is `debug`, `info` (default), `warn` or `error`.
  - `INSTANCE_ID` names the instance in its lines. The default is the host name.
- **All 26 `console.error` calls** in the server now go through the logger: `http.ts` (13), `create-server.ts` (6), `auth/middleware.ts` (1), `review/index.ts` (3), `review/helpers/roots.ts` (1) and the stdio entry `index.ts` (2). The plan counted 20 and missed the last 6.
- **Tool-entry lines moved to `debug`.** The eight lines a tool writes when it starts (`add called with a=2, b=3`, `get_weather called with latitude=…`, `read_file <path>` and the rest) print arguments or paths, so they are off by default.
- **Audit lines carry `req`.** Their shape is otherwise unchanged, and they are still always printed.
- **Not changed:** `config.ts` startup errors and the issuer CLI keep their own `console.error` calls, as planned.

### Why

- With two instances and many clients, a line like `get_weather called with …` does not say whose call it was. You could not follow one session.
- The tool handler never receives the HTTP request, so it cannot be handed a session id by hand. The context carries it instead.
- The argument lines broke the audit log's own rule, "names only", because arguments can hold locations and file paths. At `debug` they are opt-in.

### How

**Request context.** Node has a built-in store, `AsyncLocalStorage` (`node:async_hooks`), that follows an async call: everything it awaits, every timer and promise chain it starts, can read the same value. No package is needed.

1. **The request middleware** in `http.ts` calls `runWithContext({ req })` with a fresh 8-character id and runs the rest of the request inside it.
2. **`handleStateful`** adds `session` as soon as it reads the `Mcp-Session-Id` header. For `initialize` there is no header, so it adds the id after the SDK has created it.
3. **`bearerAuth`** adds `sub` after the token check passes. The token itself is never stored in the context.
4. **Any `log.info(...)`**, however deep (a tool handler, the event store, the rebuild code), reads the context and adds `req`, `session` and `sub` to the line. An explicit field on the call wins over the context.

| Field | Where it comes from |
|---|---|
| `req` | the middleware, one per HTTP request |
| `session` | the `Mcp-Session-Id` header, or the new id for `initialize` |
| `sub` | the verified token, only when `AUTH_REQUIRED=1` |
| `instance` | `INSTANCE_ID`, or the host name |

**Why some lines pass `session` by hand.** `session X opened`, `closed`, `rebuilt`, `idle` and `could not save state` pass `{ session }` as an explicit field. They run from the SDK's callbacks, from `transport.onclose` and from the response stream, where I did not want to depend on the context reaching them.

**The two formats.** The message text is exactly what it was before, and the facts go next to it, so the things that match log text keep working (the test helper, `redis-sessions.test.ts`, `docker/kill-test.mjs`).

```
today:      [mcp-demo] session 3f1c9a opened (1 active)
text:       [mcp-demo] session 3f1c9a opened (1 active) req=7f3a9c21 session=3f1c9a instance=laptop
json:       {"time":"…","level":"info","instance":"laptop","req":"7f3a9c21","session":"3f1c9a","msg":"session 3f1c9a opened (1 active)"}
```

The session id appears twice in text mode, in the message and in `session=`. That is deliberate, so old readers keep working. Two start-up lines, `mcp-demo server running on …` and `Cannot reach Redis …`, never had the `[mcp-demo] ` prefix, so they keep going without it.

### Example, from a real run

One session on a temporary server with `LOG_FORMAT=json LOG_LEVEL=debug INSTANCE_ID=laptop`. `grep <session id>` on its log gives the whole session. Each request has its own `req`, and the `add` call has three lines that share one:

```
{"level":"info", "instance":"laptop","req":"d9fdf370","session":"9c08c463-…","msg":"session 9c08c463-… opened (1 active)"}
{"level":"info", "instance":"laptop","req":"d9fdf370","session":"9c08c463-…","msg":"POST /mcp 200 13ms"}
{"level":"info", "instance":"laptop","req":"dd055286","session":"9c08c463-…","msg":"POST /mcp 202 2ms"}
{"level":"debug","instance":"laptop","req":"75056613","session":"9c08c463-…","msg":"add called with a=2, b=3"}
{"level":"info", "instance":"laptop","req":"75056613","session":"9c08c463-…","msg":"POST /mcp 200 2ms"}
{"type":"audit","req":"75056613","sub":null,"session":"9c08c463-…","tool":"add","decision":"allowed","outcome":"ok","ms":0}
```

(Shortened here: the real lines also have a `time`, and the ids are longer.) With the default settings the same session prints today's lines plus the tail, and the `add called with` line is gone:

```
[mcp-demo] POST /mcp 200 2ms req=5f36f89d session=0d2ed697-… instance=laptop
```

### Proof

- **26 new tests:** 25 in [`test/log.test.ts`](../../packages/server/test/log.test.ts) and 1 in `config.test.ts`. 17 of the log tests need no server (formats, levels, the context across awaits and overlapping requests, `setContext`, errors). 8 start the real compiled server.
- **The spike worked.** The context survives the SDK for a `tools/call` over POST, for `initialize`, for events stored while a tool runs, for the `GET /mcp` replay stream, and for a session rebuilt on a second instance with Redis. The plan has the table.
- **Mutation checks.** Taking out the middleware's context made all 8 real-server tests fail. Taking out the session from the header made 5 fail, and taking out `sub` made 1 fail. Each file was restored from a copy and the checksums matched.
- **Compatibility.** The existing tests that read log text passed unchanged. The one that failed was the config test that lists every setting, because it now has three more, and I updated it.
- **Full suite:** 327 passed and 21 skipped without Redis, and 348 of 348 with a real Redis 7 (Docker).
- **By hand:** a server in JSON mode, then in text mode, then with `LOG_LEVEL=loud`, which exits with `Invalid configuration: LOG_LEVEL: must be debug, info, warn or error`.
- **The Docker kill test** (11.4) passed with the new build, so `docker/kill-test.mjs` still finds its lines. In the containers the instance name is the container id, because compose does not set `INSTANCE_ID` yet.

### Known limits

- **The audit lines are still always printed** and keep their own shape. `LOG_LEVEL=warn` does not hide them.
- **Not tested:** whether the context reaches lines written from the response-body stream (`afterBody`) or from `transport.onclose`. Those lines pass their session by hand, so they have it either way.
- **Per instance.** Each instance logs only what it did. Following a session across two instances means reading both logs, for example `docker compose logs server-a server-b | grep <session id>`.
- **Instance names in Docker.** The default is the host name, which is the container id. 12.2 sets `INSTANCE_ID` per server in the compose file, so the stack's lines now say `instance=server-a` and `instance=server-b`.
- **Text mode has no timestamp**, as before. JSON mode has `time`.
- **The 11.4 doc's expected line** `mcp-demo server running on http://localhost:4768/mcp (stateful)` is now the start of the line. It ends with ` instance=<name>`: the host name, or `server-a` and `server-b` in the Docker stack.
- **Level names.** `warn` and `error` appear in JSON as the `level` field. In text mode the level is not printed, as before.

### New packages

None. `log.ts` imports three things that are built into Node:

| Import | What it is for here |
|---|---|
| `AsyncLocalStorage` from `node:async_hooks` | The request context: a value that follows an async call, so a log line deep in a tool handler can read the request's `req`, `session` and `sub`. It is explained under How. |
| `randomBytes` from `node:crypto` | `newRequestId()`: 4 random bytes written as 8 hex characters, the `req` of one request. It is short enough to read, and random, so ids need no counter and no state shared between instances. |
| `hostname` from `node:os` | The default `INSTANCE_ID`, so a line says which machine wrote it when nothing is set. |

Step 12.3 added `@prometheus-io/client` (explained there), and step 12.4 adds the OpenTelemetry packages.

### Test it yourself (12.1)

Use a terminal on Node 24 (`nvm use 24.22.2`) from the repo root. I ran all 11 steps myself; for the server steps I started `node build/http.js` directly, not `pnpm start:http`. You have also run all of them and they work.

1. Build:
   ```bash
   pnpm build
   ```
   If `packages/web` fails with an error and the server and client built, run it again. That intermittent failure is not from this change, and I have not found its cause.
2. Run the whole suite without Redis. Expect `Tests  327 passed | 21 skipped (348)`:
   ```bash
   pnpm test
   ```
3. Run it with Redis. Skip this if your own Redis is already on port 6379, and use that one. Expect `Tests  348 passed (348)`:
   ```bash
   docker run --rm -d --name mcp-test-redis -p 6379:6379 redis:7
   ```
   ```bash
   REDIS_URL=redis://localhost:6379 pnpm test
   ```
   ```bash
   docker stop mcp-test-redis
   ```
4. Run only the new and changed tests. Expect `Tests  42 passed | 1 skipped (43)` without Redis and `43 passed (43)` with it:
   ```bash
   pnpm exec vitest run packages/server/test/log.test.ts packages/server/test/config.test.ts
   ```
5. See the JSON format. Start a server in one terminal. A variable set in the shell beats `.env`, so this works with your own settings. The server's lines go to a file, so you can search them:
   ```bash
   MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory LOG_FORMAT=json LOG_LEVEL=debug INSTANCE_ID=laptop pnpm start:http 2> /tmp/mcp-12-1.log
   ```
6. In a second terminal, open a session and call `add`. `$SID` holds the session id:
   ```bash
   H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
   SID=$(curl -si -X POST localhost:4785/mcp "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo $SID
   ```
   ```bash
   curl -s -o /dev/null -X POST localhost:4785/mcp "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
   ```
   ```bash
   curl -s -X POST localhost:4785/mcp "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add","arguments":{"a":2,"b":3}}}'
   ```
7. Search the log for that one session. Expect JSON lines with `instance` `laptop`. The `add called with a=2, b=3` line is `debug`. It has the same `req` as the `POST /mcp 200` line after it and as the `"type":"audit"` line:
   ```bash
   grep "$SID" /tmp/mcp-12-1.log
   ```
   Stop the server with Ctrl+C when you are done.
8. See the default text format. Start the server again with no `LOG_FORMAT` or `LOG_LEVEL`, repeat step 6, and read the terminal. Expect lines like `[mcp-demo] POST /mcp 200 2ms req=5f36f89d session=… instance=…`, and **no** `add called with` line:
   ```bash
   MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
   ```
9. See the argument line come back. Add `LOG_LEVEL=debug` to the same command and repeat step 6. Expect `[mcp-demo] add called with a=2, b=3 req=… session=… instance=…`:
   ```bash
   LOG_LEVEL=debug MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
   ```
10. Check that a bad value stops the server. Expect `Invalid configuration:` then `- LOG_LEVEL: must be debug, info, warn or error`, and exit code 1:
    ```bash
    LOG_LEVEL=loud MCP_SERVER_PORT=4785 pnpm start:http
    ```
11. Check that the Docker stack still works with the new log lines. This needs `pnpm build` first (step 1). Expect six `PASS` lines and `KILL TEST PASSED`. It stays untested by you until you run it:
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
    ```bash
    node docker/kill-test.mjs
    ```
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```

## 12.2 Health and readiness

### What

- **`src/admin.ts` (new):** a second, small listener with two endpoints.
  - `GET /healthz` answers `200 {"status":"ok"}` as long as the process answers.
  - `GET /readyz` answers `200 {"status":"ready"}`, or `503 {"status":"not ready","reason":"…"}`. The reason is `shutting down` or `session store unavailable`.
- **Two settings**, checked at startup in `config.ts`:
  - `ADMIN_PORT` turns the listener on. **Unset, nothing listens.** It must differ from the MCP port, or the server refuses to start.
  - `ADMIN_HOST` is where it binds. The default is `127.0.0.1`, so only this machine can reach it.
- **Readiness asks Redis** when sessions live there: a `PING` that must answer within 1 second, reused for 2 seconds. With the memory store there is nothing to ask, so it is always ready.
- **Compose:** each server now has a healthcheck on its own `/readyz`, the proxy waits for both servers to be healthy, and each server has its own `INSTANCE_ID` (`server-a`, `server-b`).
- **Not changed:** the MCP port. `/healthz` and `/readyz` there answer `404`, as any unknown path does.

### Why

- **An orchestrator needs two different answers.**
  - "Should I restart this server?" is liveness, `/healthz`.
  - "Should I send it traffic?" is readiness, `/readyz`.
  - If liveness looked at Redis, a Redis outage would make the orchestrator restart every healthy server, which fixes nothing and makes it worse. So `/healthz` never asks Redis, and it stays `200` while the server shuts down. Failing it then would get the process killed in the middle of draining.
- **A separate port** (decision D6), because the MCP port carries the Origin, auth and rate-limit guards and sits behind the proxy. A probe should not need a token, and nothing meant for operators should be reachable through the proxy by accident. The cost is one more port.
- **The issuer is not a readiness check** (decision D7). Its keys are cached, so a short issuer outage does not stop tokens from being checked. If readiness depended on it, an issuer outage would take every instance out of rotation at once.
- **Instance names.** With two servers writing logs, `instance=server-a` is readable and a container id is not.

### How

```mermaid
flowchart LR
  P[Probe or compose healthcheck] --> HZ["GET /healthz"]
  P --> RZ["GET /readyz"]
  HZ --> OK1["200 ok"]
  RZ --> SD{shutting down?}
  SD -- yes --> NO["503 shutting down"]
  SD -- no --> C{"cached result under 2 s old?"}
  C -- yes --> R["reuse it"]
  C -- no --> PING["Redis PING, 1 s limit"]
  PING --> R
  R --> OK2["200 ready, or 503 session store unavailable"]
```

1. **`createAdminApp`** builds a small Hono app from three things: a function that says whether shutdown has begun, a list of checks, and two timings. It knows nothing about Redis; `http.ts` passes the Redis check in. That is what makes it testable without a server.
2. **The Redis check** in `http.ts` is `redis.ping()` on the same client the session store uses. When Redis is away, that client fails the command at once (it does not queue it), so the probe does not wait.
3. **A check that fails, or takes over 1 second, counts as not ready.** The answer names the check (`session store unavailable`) and never the error, because a Redis error can contain the connection URL, which can hold a password.
4. **Probes that arrive together share one check**, and a result is reused for 2 seconds. A burst of probes cannot hammer Redis.
5. **Only a change of state is logged**, so a probe every 2 seconds does not fill the log:
   ```
   [mcp-demo] readiness: not ready (session store unavailable) instance=server-a
   [mcp-demo] readiness: ready again instance=server-a
   ```
   Probes to the admin port are not requests to the MCP app, so they are not in the request log either.
6. **If the admin port is taken**, the server prints `Cannot start the admin listener on 127.0.0.1:4771 (EADDRINUSE). Check ADMIN_PORT and ADMIN_HOST.` and exits with code 1. A server that silently has no health endpoint would look unhealthy to everything watching it.

**The compose healthcheck:**

```yaml
healthcheck:
  test: ["CMD", "wget", "-qO-", "http://127.0.0.1:4771/readyz"]
  interval: 2s
  timeout: 2s
  start_period: 30s
  retries: 3
```

- **It runs inside the container**, so `ADMIN_HOST` can stay `127.0.0.1` and the admin port needs no `ports:` entry. From your Mac and from other containers it is unreachable.
- **`wget` exits 1 on a `503`** as well as on a refused connection (I checked this in the `node:24.22.2-alpine` image), so "Redis is away" turns the server unhealthy. A `200` exits 0.
- **`start_period: 30s`** means failed probes in the first 30 seconds do not count, so a slow start is fine. After that, 3 failed probes in a row, about 6 seconds, mark the server unhealthy. The 11.4 value was `retries: 15` with no start period, which would have taken about 30 seconds to notice an outage.
- **The proxy** now has `depends_on` with `condition: service_healthy` for both servers, so it starts only when they can serve. `docker compose up -d --wait` returns when all five containers are healthy.
- **`INSTANCE_ID`** is set per server through a shared environment block. YAML's `<<` merge is shallow, so a service that sets its own `environment:` would replace the whole block. The file merges the shared block into each server's `environment:` instead.

### Example, from a real run

Local server with `ADMIN_PORT=4771`, memory store:

```
$ curl http://127.0.0.1:4771/healthz     {"status":"ok"} [200]
$ curl http://127.0.0.1:4771/readyz      {"status":"ready"} [200]
$ curl http://127.0.0.1:4785/healthz     [404]        (the MCP port)
$ curl http://127.0.0.1:4771/metrics     [404]        (12.3 adds it)
```

With a Redis container stopped and started again (the probe ran every 1.5 seconds):

```
19:29:47  readyz {"status":"ready"} [200]                                                   healthz {"status":"ok"} [200]
          --- docker stop
19:29:50  readyz {"status":"not ready","reason":"session store unavailable"} [503]          healthz {"status":"ok"} [200]
          --- docker start
19:29:55  readyz {"status":"not ready","reason":"session store unavailable"} [503]          healthz {"status":"ok"} [200]
19:29:57  readyz {"status":"ready"} [200]                                                   healthz {"status":"ok"} [200]
```

In the Docker stack, with Redis stopped, `docker compose ps` showed both servers `(unhealthy)` about 6 seconds later, and `(healthy)` again about 4 seconds after Redis started. Each server logged one `not ready` line and one `ready again` line.

### Proof

- **16 new tests:** 14 in [`test/admin.test.ts`](../../packages/server/test/admin.test.ts) and 2 in `config.test.ts`.
  - 10 test the admin app with no server: the three answers, a check that fails, hangs or recovers, the cache and the shared check, that the error text never reaches the answer or the log, and that only a change is logged.
  - 3 start the real compiled server: the endpoints on `ADMIN_PORT` and neither on the MCP port, no listener without `ADMIN_PORT`, and the exit when the port is taken.
  - 1 uses real Redis. It starts the server behind a small TCP forwarder ([`test/helpers/tcp-forwarder.ts`](../../packages/server/test/helpers/tcp-forwarder.ts)), cuts it, checks `/readyz` is `503` and `/healthz` is `200`, restores it, and checks `/readyz` is `200` again. It never touches the shared Redis. It is skipped without `REDIS_URL`.
- **Mutation checks.** Each break below made the test I expected fail, and the files were restored from a copy with matching checksums:
  - Ignoring the shutting-down flag failed 1 test.
  - Making `/healthz` depend on the checks failed 1.
  - Removing the cache failed 1.
  - Putting the error text in the answer failed 4.
  - Removing the listener's error handler failed the port-taken test.
  - Never asking Redis failed the real-Redis test.
- **A race in my own test.** Under parallel load the real-Redis test failed 3 times in about 36 runs: the helper returns when the MCP port is up, and the admin listener reports a moment later, so the first probe was refused. The tests now wait for the `admin endpoints on` line first, and 24 of 24 runs then passed under the same load.
- **Full suite:** 342 passed and 22 skipped without Redis, and 364 of 364 with Redis 7 (Docker).
- **By hand:**
  - The endpoints in memory mode, with the admin port bound to `127.0.0.1` only.
  - No listener without `ADMIN_PORT`.
  - `ADMIN_PORT` equal to the MCP port exits 1 with the config message, and a taken port exits 1 with the clear line.
  - Stateless mode with `ADMIN_HOST=0.0.0.0`, which listens on `*:4771`.
  - A dedicated Redis container stopped and started, as above.
- **In Docker:** the stack came up in about 7 seconds with `--wait`, both servers healthy. The admin port is not reachable from the host. The kill test passed (six `PASS` lines). Redis stopped and started made the servers unhealthy and healthy again, as above.

### Known limits

- **Shutdown is not graceful yet.** `/readyz` answers `503 shutting down` as soon as the shutdown flag is set, and a test proves it, but today `SIGTERM` exits right after closing the sessions, so you cannot watch it. The drain that makes it visible comes in 12.5.
- **Results are up to 2 seconds old.** Add up to 6 seconds in Docker before the healthcheck notices.
- **The proxy does not use `/readyz`.** Open-source nginx has no active health checks. The proxy waits for healthy servers only at startup, and afterwards relies on its own failed-connection skipping from 11.4. `/readyz` helps compose and an orchestrator.
- **The admin port has no auth, on purpose.** Bind it to `127.0.0.1`, or to a private network. `ADMIN_HOST=0.0.0.0` makes it reachable from anything that can reach the host, so keep that port off the public network. The answers hold only `ok`, `ready` and a short reason.
- **Order at start-up.** The admin listener reports after the MCP one. If its port is taken, the MCP server may already have printed `server running on …` before the process exits with code 1.
- **Stateless mode:** the listener works and I checked it by hand (`/readyz` `200`, `ADMIN_HOST=0.0.0.0`), but there is no automated test for it. The Redis check applies whenever `SESSION_STORE=redis`, because the server needs Redis at start-up in either mode.
- **The stdio server has no admin listener.** It has no port.
- **Not tested:** an IPv6 `ADMIN_HOST`. The log line writes it in brackets, but I did not run it.
- **`/metrics`** is a `404` until 12.3.

### New packages

None. Everything it uses is already in the project:

| Import | What it is for here |
|---|---|
| `Hono` from `hono` | Builds the small admin app: the two routes, and a `404` for every other path. |
| `serve` from `@hono/node-server` | Opens the listener on `ADMIN_PORT`, in the same process as the MCP listener. |
| the `ioredis` client from 11.2 | Sends the `PING` that `/readyz` uses. It is the same client the session store uses, so the check tests the connection the sessions depend on. |

### Test it yourself (12.2)

Use two terminal tabs, on Node 24 (`nvm use 24.22.2`), from the repo root. I ran all of these steps myself (the server steps with `node build/http.js` directly, not `pnpm start:http`). You ran them too and they work.

1. Build:
   ```bash
   pnpm build
   ```
   If `packages/web` fails and the server and client built, run it again. That failure is intermittent and its cause is not found.
2. Run the whole suite without Redis. Expect `Tests  342 passed | 22 skipped (364)`:
   ```bash
   pnpm test
   ```
3. Run it with Redis. Skip starting one if your own Redis is already on port 6379. Expect `Tests  364 passed (364)`:
   ```bash
   docker run --rm -d --name mcp-test-redis -p 6379:6379 redis:7
   ```
   ```bash
   REDIS_URL=redis://localhost:6379 pnpm test
   ```
   ```bash
   docker stop mcp-test-redis
   ```
4. Run only the new and changed tests. Expect `Tests  33 passed | 1 skipped (34)` without Redis and `34 passed (34)` with it:
   ```bash
   pnpm exec vitest run packages/server/test/admin.test.ts packages/server/test/config.test.ts
   ```
5. **Tab 1:** start a server with the admin listener on. Expect two lines: `mcp-demo server running on http://localhost:4785/mcp (stateful) instance=<host>` and `[mcp-demo] admin endpoints on http://127.0.0.1:4771 (/healthz, /readyz) instance=<host>`:
   ```bash
   MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
   ```
6. **Tab 2:** probe it. Expect `{"status":"ok"} [200]` and then `{"status":"ready"} [200]`:
   ```bash
   curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/healthz
   ```
   ```bash
   curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/readyz
   ```
7. **Tab 2:** check the MCP port does not serve them, and that `/metrics` is not there yet. Expect `404` three times:
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4785/healthz
   ```
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4785/readyz
   ```
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4771/metrics
   ```
8. **Tab 2:** check where the admin port is bound. Expect `127.0.0.1:4771` and not `*:4771`:
   ```bash
   lsof -nP -iTCP:4771 -sTCP:LISTEN
   ```
   In tab 1, the two `404` lines for the MCP port are in the log, and the probes to the admin port are not.
9. **Tab 1:** press Ctrl+C, then start without `ADMIN_PORT`. Expect no `admin endpoints` line:
   ```bash
   MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
   ```
10. **Tab 2:** nothing should answer on the admin port. Expect `000`:
    ```bash
    curl -s -m 2 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4771/readyz
    ```
11. **Tab 1:** press Ctrl+C. Check that using the same port for both is refused. Expect `Invalid configuration:` then `- ADMIN_PORT: must differ from the MCP port (the admin listener is a separate port)`, and exit code 1:
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4785 pnpm start:http
    ```
    ```bash
    echo $?
    ```
12. **Tab 2:** make the admin port busy, and leave this running:
    ```bash
    node -e "require('net').createServer().listen(4771,'127.0.0.1')"
    ```
    **Tab 1:** start the server on it. Expect `Cannot start the admin listener on 127.0.0.1:4771 (EADDRINUSE). Check ADMIN_PORT and ADMIN_HOST.`, and exit code 1 (the MCP line may print first):
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
    ```
    Then press Ctrl+C in tab 2 to free the port.
13. **Redis away and back, locally.** Start a separate Redis on port 6390, so yours on 6379 is not touched:
    ```bash
    docker run -d --name mcp-readyz-redis -p 6390:6379 redis:7
    ```
    **Tab 1:** start the server on it:
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=redis REDIS_URL=redis://localhost:6390 pnpm start:http
    ```
    **Tab 2:** probe every 1.5 seconds, and leave it running. Expect `{"status":"ready"}`:
    ```bash
    while true; do date +%T; curl -s http://127.0.0.1:4771/readyz; echo; sleep 1.5; done
    ```
    **A third tab:** stop Redis. Within about 3 seconds tab 2 shows `{"status":"not ready","reason":"session store unavailable"}`:
    ```bash
    docker stop mcp-readyz-redis
    ```
    Start it again. Within about 4 to 8 seconds tab 2 shows `{"status":"ready"}` (it took about 4 in my run, because the client reconnects with a short backoff):
    ```bash
    docker start mcp-readyz-redis
    ```
    Tab 1 has exactly one `readiness: not ready (session store unavailable)` line and one `readiness: ready again` line. Then press Ctrl+C in tabs 1 and 2, and clean up:
    ```bash
    docker rm -f mcp-readyz-redis
    ```
14. **Docker: health.** Start the stack and wait. Expect `Healthy` for redis, issuer, server-a, server-b and proxy, in about 7 seconds:
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
    ```bash
    docker compose -f docker/compose.scale.yml ps
    ```
    Expect `(healthy)` for server-a and server-b. The proxy has no healthcheck.
15. **Docker: the admin port is private.** From inside a server it answers. From your Mac it does not. Expect `{"status":"ready"}` and then `http 000` (if you have your own server on 4771, stop it first):
    ```bash
    docker compose -f docker/compose.scale.yml exec -T server-a wget -qO- http://127.0.0.1:4771/readyz
    ```
    ```bash
    curl -s -m 2 -o /dev/null -w 'http %{http_code}\n' http://127.0.0.1:4771/readyz
    ```
16. **Docker: instance names.** Expect `instance=server-a` and `instance=server-b` on the lines:
    ```bash
    docker compose -f docker/compose.scale.yml logs --no-log-prefix server-a server-b
    ```
17. **Docker: the kill test still passes.** Expect six `PASS` lines and `KILL TEST PASSED`:
    ```bash
    node docker/kill-test.mjs
    ```
18. **Docker: Redis away.** Stop it, wait about 8 seconds, and look. Expect both servers `(unhealthy)`:
    ```bash
    docker compose -f docker/compose.scale.yml stop redis
    ```
    ```bash
    docker compose -f docker/compose.scale.yml ps
    ```
    The `wget` command shows `HTTP/1.1 503`, so use `node` to see the body. Expect `503 {"status":"not ready","reason":"session store unavailable"}`:
    ```bash
    docker compose -f docker/compose.scale.yml exec -T server-a node -e "fetch('http://127.0.0.1:4771/readyz').then(async r => console.log(r.status, await r.text()))"
    ```
    `/healthz` is still `200`. Expect `{"status":"ok"}`:
    ```bash
    docker compose -f docker/compose.scale.yml exec -T server-a wget -qO- http://127.0.0.1:4771/healthz
    ```
19. **Docker: Redis back.** Start it, wait about 5 seconds, and look. Expect both servers `(healthy)` again, and one `not ready` and one `ready again` line per server:
    ```bash
    docker compose -f docker/compose.scale.yml start redis
    ```
    ```bash
    docker compose -f docker/compose.scale.yml ps
    ```
    ```bash
    docker compose -f docker/compose.scale.yml logs --no-log-prefix server-a server-b | grep "readiness:"
    ```
20. **Docker: clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```

## 12.3 Metrics

### What

This step brings a package, five names imported from it and several new terms (scrape, label, cardinality and others). Each one is explained, with what it is for and where it is used, under [New names and terms](#new-names-and-terms-123).

- **`src/metrics.ts` (new):** one registry of counters and timings, from `@prometheus-io/client`. Nine metrics of ours, plus the library's own process metrics (CPU, memory, event-loop lag):

  | Metric | Type | Labels | What it counts |
  |---|---|---|---|
  | `mcp_http_requests_total` | counter | `method`, `status_class` | Every request on the MCP port, whatever the path |
  | `mcp_http_request_duration_seconds` | histogram | `method`, `status_class` | Time until the response is **ready** (see Known limits: not the tool's run time) |
  | `mcp_tool_calls_total` | counter | `tool`, `outcome` | Tool calls that reached a handler, `ok` or `error` |
  | `mcp_tool_call_duration_seconds` | histogram | `tool` | How long the tool itself took |
  | `mcp_sessions_active` | gauge | none | Sessions with live objects in this process |
  | `mcp_session_rebuilds_total` | counter | none | Sessions rebuilt here from a record another instance saved |
  | `mcp_store_unavailable_total` | counter | none | Requests answered `503` because the session store was away |
  | `mcp_refusals_total` | counter | `reason` | Requests refused before any tool ran: `unauthorized` (401), `forbidden` (403), `too_large` (413), `rate_limited` (429) |
  | `mcp_stream_events_total` | counter | `kind` | Stream events saved for resuming (`stored`) and sent again on a reconnect (`replayed`) |

- **`GET /metrics` on the admin port**, next to `/healthz` and `/readyz`. There is no new setting: it is on whenever `ADMIN_PORT` is set. The answer is the text format a Prometheus scraper reads, with `Cache-Control: no-store`.
- **Not changed:** the MCP port (`/metrics` there is `404`, like any unknown path) and `src/audit.ts`.

### Why

- **Logs and metrics answer different questions.** A log line says what happened to one session. A metric says how often, how fast and how many failed across all of them, and it costs the same however many requests there are.
- **Cardinality is the rule that matters.** Every distinct set of label values is its own time series that the scraper stores for as long as it keeps data. A label built from client input lets one caller create millions of series and take the metrics system down. A caller can send any tool name, so a label of `tool="made_up_1"`, `made_up_2`, and so on would do exactly that. So every label here comes from a small fixed set, and anything outside it becomes `other`:
  - `tool` takes a name from a list in the code (`KNOWN_TOOLS`), else `other`.
  - `method` takes one of seven HTTP methods, else `other`.
  - `status_class` is `1xx` to `5xx`, `outcome` is `ok` or `error`, and `reason` and `kind` are the fixed words in the table.
  - A session id, the caller's `sub`, a token and the request path are never labels.
- **The admin port again (D6).** Names, counts and process details are useful to an attacker too, so `/metrics` stays off the MCP port and on `127.0.0.1` by default.
- **Per instance.** Each process counts only what it handled. A total across instances is the scraper's job (summing them); this project does not run one.

### How

```mermaid
flowchart LR
  R[Request on the MCP port] --> MW["Request middleware: after the response is ready, count method and status class"]
  MW --> REF{"401, 403, 413 or 429?"}
  REF -- yes --> RC["mcp_refusals_total"]
  T["tools/call reaches a handler"] --> AU["Audit sink: tool name, outcome, ms"]
  AU --> TC["mcp_tool_calls_total and the duration"]
  H["rebuilt, 503, event stored or replayed"] --> CT["their own counters"]
  S[Scraper or curl] --> AD["Admin port: GET /metrics"]
  AD --> REG["registry.metrics(): the text"]
```

1. **One registry per server.** `createMetrics()` makes its own `Registry` and not the library's global one, so two servers in one test process do not share counters.
2. **Requests.** The request middleware from 12.1 already wraps every request. After the response is ready it counts one request with two labels, and adds a refusal when the status is `401`, `403`, `413` or `429`. The refusal reason comes from the status code only, so a `403` covers a foreign Origin, a missing scope, and a session that belongs to another caller.
3. **Tool calls.** The audit wrapper already sees every call that reaches a handler, so `http.ts` gives it a sink that writes the audit line and counts the call. `audit.ts` itself did not change. A call the scope guard refuses never gets this far, and is counted as a `403` refusal.
4. **The `tool` label.** The name goes through `toolLabel()`, which returns it only if it is in `KNOWN_TOOLS`. A test lists the tools over `tools/list` and fails if the list and the allow-list differ, so a new tool cannot silently become `other`.
5. **Sessions.** `mcp_sessions_active` is a gauge that reads `sessions.size` when it is scraped, so it is always the real count and nothing has to remember to decrement it.
6. **Rebuilds, outages and stream events** are counted where the code already logs them: the "rebuilt from the store" line, the `503` for a store outage, and the event store (which gets a small optional hook, so counting does not need `EVENT_STORE_DEBUG`).
7. **Fixed sets start at 0.** Refusals, stream events, and every tool with both outcomes are created at 0. A graph then shows "none yet" and `rate()` works from the first event. It also means 50 made-up tool names add no series at all.
8. **The route.** `GET /metrics` returns `registry.metrics()` with the library's content type (`text/plain; version=0.0.4; charset=utf-8`). If rendering fails, the answer is `500` with no body: the text of a library error is not for callers.

### Example, from a real run

Local server with `ADMIN_PORT=4787`, memory store. I opened a session, called `add` twice, called `divide` by zero, called a made-up tool name, and sent one bad request with no session. This is what `/metrics` said (the `_bucket` lines are left out):

```
mcp_http_requests_total{method="POST",status_class="2xx"} 6
mcp_http_requests_total{method="POST",status_class="4xx"} 1
mcp_tool_calls_total{tool="add",outcome="ok"} 2
mcp_tool_calls_total{tool="divide",outcome="error"} 1
mcp_tool_calls_total{tool="other",outcome="error"} 1
mcp_tool_call_duration_seconds_count{tool="add"} 2
mcp_sessions_active 1
mcp_session_rebuilds_total 0
mcp_store_unavailable_total 0
mcp_refusals_total{reason="unauthorized"} 0
mcp_stream_events_total{kind="stored"} 0
```

The six `2xx` are `initialize`, `initialized` and four tool calls. The response headers were `content-type: text/plain; version=0.0.4; charset=utf-8` and `cache-control: no-store`. The whole output had 38 metric families, 9 of them ours and the rest the library's.

### Proof

- **24 new tests** in [`test/metrics.test.ts`](../../packages/server/test/metrics.test.ts): 22 run without Redis, and the 2 real-Redis ones are skipped without `REDIS_URL`.
  - 3 test the label helpers, and 9 test the registry with no server: counts and durations, refusals by status, tool calls, that 50 made-up names add no series, that fixed sets start at 0, the gauge, that two registries stay apart, the library metrics, and events counted without the debug log.
  - 3 test the admin route: it is `404` unless given a source, it serves the text with its content type and `no-store`, and a render error is a `500` with no body.
  - 7 start the real compiled server:
    - a known mix of calls and the session gauge going down after `DELETE`;
    - 50 made-up tool names add no series and appear nowhere in the output;
    - `/metrics` is `404` on the MCP port, and 20 made-up paths are 20 counts in one series;
    - a too-large body and requests over the rate limit are counted;
    - with auth on, a `401` and a `403` are counted, and neither the token, the session id, the caller's `sub` nor a made-up name appears anywhere in the output, and the label names on our metrics are the fixed list;
    - events saved for resuming are counted;
    - the server lists exactly the tools in `KNOWN_TOOLS`.
  - 2 use real Redis: a session rebuilt on the instance that did not open it is counted, and a request answered `503` because Redis was cut (through the TCP forwarder from 12.2) is counted. The first needs two servers on one Redis.
- **Mutation checks.** I broke the code 7 ways, rebuilt each time, and ran the file. Each break made the tests I expected fail, and the files were restored from a copy with matching checksums:

  | Break | Tests that failed |
  |---|---|
  | The request middleware no longer counts | 5 |
  | Tool calls no longer counted (plain audit sink) | 4 |
  | The `tool` label is not clamped | 3 |
  | A rebuild is not counted | 1 |
  | A store outage is not counted | 1 |
  | Stored events are not counted | 2 |
  | `/metrics` not given to the admin app | 8 |

- **Two mistakes in my own tests, fixed.** The path test forgot that my earlier probe had already created the `GET 4xx` series. The auth test read the body of a refused call, which is empty.
- **No flakiness in the file:** 8 of 8 runs in parallel passed, with Redis.
- **By hand**, with the output above, and the slow-tool check in Known limits.
- **Full suite:** `pnpm test` gave 364 passed and 24 skipped without Redis, and 388 of 388 with `REDIS_URL` set (Redis 7). That is 22 passed and 2 skipped more than after 12.2 (342 passed and 22 skipped), which is the 24 new tests.
- **A stalled machine failed other tests.** Earlier full runs happened while the machine was stalled (load average up to about 99, and test files taking about 1000 seconds), and a different unrelated test failed in each run. The five files that failed (`http-guards`, `http`, `log`, `metrics` and `redis-sessions`) each passed on their own, one at a time, once the load fell to about 20. The two full runs above started at a load of about 15 to 18. I put the cause down to the machine and not the code, as in 11.3, but I did not trace each stalled failure to one line.
- **In Docker** (the five-container stack, auth on). I got a token from the issuer, opened a session through the proxy on port 4790 and made six calls: `add` four times, `divide` by zero, and a made-up tool name.
  - The servers counted `add` ok 4 and `divide` error 1. The made-up name was refused with `403`, because an unknown tool needs a scope nobody has, so it shows under `mcp_refusals_total{reason="forbidden"}` and not under `other`. A request with no token counted as `unauthorized`.
  - `/metrics` through the proxy port was `404`. From the Mac, port 4771 refused the connection, because the admin port is not published. Inside a container it answered.
  - All ten requests of that run went to `server-a`, so `server-b` showed no traffic. I did not look into why.
  - The kill test passed. Afterwards the surviving instance, `server-b`, showed `mcp_session_rebuilds_total 1`, `get_home_weather` ok 1 and `mcp_sessions_active 1`. The test had restarted `server-a`, so its counters were back at 0.
  - Each container showed 42 metric families: our 9 and 33 from the library.

### Known limits

- **`mcp_http_request_duration_seconds` stops when the response starts, not when the tool finishes.** I measured it: a `get_weather` call against a fake upstream that waits 1.5 seconds took 1.54 seconds by `curl`, the tool histogram recorded 1.538 seconds, and the HTTP histogram recorded 5 milliseconds. A streamed reply starts early. So "how long did tool calls take" is `mcp_tool_call_duration_seconds`, and the HTTP histogram is for the time to start answering.
- **Tool durations are whole milliseconds.** They come from the audit line's `ms`, so a very fast call shows as 0.001 or 0 seconds.
- **Per instance, no totals.** Counters also start from 0 when a process restarts; a scraper's `rate()` is built for that.
- **`mcp_sessions_active` counts live objects in this process**, not session records in Redis. A session another instance holds is not counted here until this one rebuilds it.
- **A `403` is one bucket.** It covers a foreign Origin, an insufficient scope and a session that belongs to another caller. The log and audit lines say which.
- **The admin port has no auth, on purpose** (D6), and `/metrics` is on it. The output holds names, counts and process details. Keep the port on `127.0.0.1` or a private network.
- **No Prometheus server was run.** The output was read with `curl`. I did not point a real scraper at it.
- **Library metrics differ by platform.** The library's README says some memory and file-descriptor metrics are only available on Linux, so the Docker containers can show families that a Mac run does not. I counted 38 families on the Mac and 42 in the Docker containers: the same 9 of ours, and 33 library families against 29.
- **Not tested:** `/metrics` in stateless mode (the gauge would always read 0, because stateless keeps no sessions), and an IPv6 `ADMIN_HOST`.
- **Node 22 or newer.** `@prometheus-io/client` needs Node `^22 || ^24 || >=26`. CI pins 24.22.2. The machine also has Node 20.19.5 installed, which this package does not support.

### New packages

| Package | Version | What it is | Why we use it | Where |
|---|---|---|---|---|
| `@prometheus-io/client` | 0.16.1 | The Prometheus project's own client library for Node.js: `Counter`, `Gauge` and `Histogram` objects, a `Registry` that holds them, and `registry.metrics()`, which writes everything in the text format a Prometheus scraper reads. | Metrics are a pull model: the server only keeps the numbers and answers `GET /metrics`, and nothing else has to run. Writing the text format and histogram buckets by hand would be easy to get subtly wrong. | `packages/server`, imported only in `src/metrics.ts` |

- **It replaces `prom-client`.** The plan chose `prom-client` 15.1.3. `pnpm add` printed `deprecated`, and `npm view` says "prom-client has been replaced by @prometheus-io/client". The README of the new package says it was previously published as `prom-client`. I unpacked both and compared them: the same files and classes, and only additive differences in the type definitions.
- **The cost:** it is version 0.16.1, so pre-1.0, and it was first published on 2026-08-21. It needs Node 22 or newer.
- **The names we import from it** (`Counter`, `Gauge`, `Histogram`, `Registry`, `collectDefaultMetrics`) are explained one by one under [New names and terms](#new-names-and-terms-123).
- **Its own dependencies** are `@opentelemetry/api` and `tdigest`. `@opentelemetry/api` is the small API package that step 12.4 uses for traces, and it does nothing on its own until an SDK is set up.

### New names and terms (12.3)

**The import line**, in [`src/metrics.ts`](../../packages/server/src/metrics.ts):

```ts
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
```

Everything in the library that this project uses is in that one line, and it is imported in that one file only.

| Name | What it is | What we use it for | From the real output |
|---|---|---|---|
| `Counter` | A number that only goes up, and starts again at 0 when the process restarts. `.inc()` adds 1. | Counting events: requests, tool calls, refusals, rebuilds, store outages and stream events (6 counters). A scraper turns a counter into "per second" with `rate()`, and knows a restart is a reset, not a fall. | `mcp_tool_calls_total{tool="add",outcome="ok"} 4` |
| `Gauge` | A number that goes up and down: a current level, not a running total. | `mcp_sessions_active`. It has a `collect()` function, which the library runs when `/metrics` is read. Ours sets the gauge to `sessions.size` at that moment, so it cannot drift away from the real map of sessions, and no code has to remember to subtract when a session closes. | `mcp_sessions_active 1` |
| `Histogram` | Durations sorted into buckets. For each limit (0.005 s, 0.01 s, up to 10 s, then "everything") it counts how many were at or under it, and it also keeps the total time and the count. | Request and tool-call times (2 histograms). One "last duration" number would hide the slow calls. With buckets a scraper can work out the average (sum divided by count) and a percentile such as p95, across every instance. We pass no `buckets`, so the library's defaults are used. | `mcp_tool_call_duration_seconds_bucket{le="0.005",tool="add"} 4`, then `_sum` and `_count` |
| `Registry` | The container that holds the metrics and writes them out as text. `registry.metrics()` is the text and `registry.contentType` is the header that goes with it. | `createMetrics()` makes its own, so two servers in one test process do not share counters, and giving a metric the same name twice cannot throw. `GET /metrics` returns `registry.metrics()`. | the whole `/metrics` answer |
| `collectDefaultMetrics` | A function that adds the metrics the Prometheus project recommends for any program: CPU time, memory, open file descriptors, event-loop lag, garbage collection and the Node version. | A slow server is often the machine and not our code, and these come with no work from us. They are read at scrape time. We pass `{ register: registry }` so they land in our registry and not the library's global one. `createMetrics({ defaultMetrics: false })` leaves them out. That adds 29 families on the Mac and 33 in Docker. | `process_resident_memory_bytes 116744192`, `nodejs_eventloop_lag_seconds 0` |

The package also has a `Summary` type, which this project does not use.

**Terms and names of our own:**

| Term | What it is | Why it is here |
|---|---|---|
| **Prometheus** | An open-source metrics system. Nothing is sent to it: it asks each server for its numbers on a timer and stores them as a series over time. | It explains the shape of this step. The server only keeps numbers and answers `GET /metrics`, and nothing else has to run. We did not run a Prometheus server (see Known limits). |
| **Scrape and the text format** | One scrape is one `GET /metrics`. The answer is plain text: a `# HELP` line (what the metric means), a `# TYPE` line (counter, gauge or histogram), then one line per series. | Any scraper, or `curl`, can read it. The same lines are in the example above. |
| **Metric, label and series** | A metric is a name, such as `mcp_tool_calls_total`. A label is a key and value on it, such as `tool="add"`. Each distinct combination of labels is one series, and the scraper stores each one separately. | Labels let one metric be split by tool and outcome, so there is no separate metric name for each. |
| **Cardinality** | How many series there are. | It is the reason for the next two rows. A label taken from client input, such as a tool name the caller made up, would let one caller create series without limit. |
| **`KNOWN_TOOLS` and `other`** ([metrics.ts:21](../../packages/server/src/metrics.ts)) | The list of tool names the server registers, and the rule that any other name is counted as `other`. `toolLabel()` and `methodLabel()` apply it. | It keeps the `tool` label to a fixed set. A test lists the tools over `tools/list` and fails if the list and `KNOWN_TOOLS` differ, so a new tool cannot silently become `other`. |
| **Status class** (`statusClass()`) | `404` becomes `4xx`, `503` becomes `5xx`. | Five classes, not one series per status code. |
| **Fixed sets start at 0** | Refusals, stream events and every tool with both outcomes are created with the value 0 before anything happens. | A graph then shows "none yet" and not "no data", and `rate()` works from the first event. |
| **Metric names** | `_total` ends a counter's name and `_seconds` ends a time, as in `mcp_http_requests_total`. | This is the Prometheus naming convention. The package's README points to its guidance at prometheus.io/docs/practices/naming. |
| **`createMetrics()` and `Metrics`** ([metrics.ts:55](../../packages/server/src/metrics.ts)) | The one function that builds the registry and the nine metrics, and returns small methods: `request()`, `toolCall()`, `sessionRebuilt()`, `storeUnavailable()`, `streamEvent()`, plus `render` and `contentType`. | `http.ts` calls these at places that already log the same event (for example [http.ts:364](../../packages/server/src/http.ts) for each finished request), so no counting code is spread through the handlers. |
| **`MetricsSource`** ([admin.ts:23](../../packages/server/src/admin.ts)) | A small type: a `contentType` and a `render()` that returns the text. | The admin app serves `/metrics` from this and does not import the library. A test can hand it fake text, and a render error becomes a `500` with no body. |
| **`onEvent`** ([event-store.ts:194](../../packages/server/src/event-store.ts)) | An optional callback on the event store, called each time an event is saved (`stored`) and each time one is sent again (`replayed`). | It lets a counter follow the events without the debug log being on, and the event store does not import the metrics code. |
| **`paths`** ([admin.ts:132](../../packages/server/src/admin.ts)) | An option of `startAdminServer`: the list of paths to print in the start-up line. | So the start-up line lists every route the admin app serves: `http.ts` passes `/healthz`, `/readyz` and `/metrics`. Before 12.3 the list was fixed at the first two. It changes the log line and nothing else. |

A real piece of the text format, from a server after four `add` calls:

```
# HELP mcp_tool_calls_total Tool calls that reached a handler, by tool and outcome.
# TYPE mcp_tool_calls_total counter
mcp_tool_calls_total{tool="add",outcome="ok"} 4
```

### Test it yourself (12.3)

Use two terminal tabs, on Node 24 (`nvm use 24.22.2`), from the repo root. Tab 1 runs the server and tab 2 runs `curl`. I ran steps 1 to 7 myself, with the server started as `node build/http.js` and not `pnpm start:http`. I ran steps 8 to 13, the Docker ones, as one bash script with the same commands, and did not type them into zsh. You have not run any of them yet.

1. **Build.** If `packages/web` stops with a Next.js security notice, run the build again: that has been the cause of the earlier "intermittent" failure, and a second run passed each time.
   ```bash
   pnpm build
   ```
2. **Run the new tests.** Expect `22 passed | 2 skipped (24)`. With Redis running and `REDIS_URL=redis://localhost:6379` set, expect `24 passed (24)`:
   ```bash
   pnpm exec vitest run packages/server/test/metrics.test.ts
   ```
3. **Tab 1:** start a server with the admin port on. Expect `admin endpoints on http://127.0.0.1:4771 (/healthz, /readyz, /metrics)`:
   ```bash
   MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
   ```
4. **Tab 2:** open a session and make a few calls. Set the headers and get a session id first, as in the 12.1 steps. Then run these three, one after the other. The last one is a tool name that does not exist:
   ```bash
   H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
   ```
   ```bash
   SID=$(curl -si -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
   ```
   ```bash
   curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
   ```
   ```bash
   for body in '{"name":"add","arguments":{"a":2,"b":3}}' '{"name":"add","arguments":{"a":1,"b":1}}' '{"name":"divide","arguments":{"a":1,"b":0}}' '{"name":"made_up_tool_1","arguments":{}}'; do curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":$body}"; done
   ```
5. **Tab 2:** read the counts, leaving out everything that is 0. Expect `add` ok 2, `divide` error 1, `other` error 1, 6 POSTs with `2xx` and 1 with `4xx` only if you also sent a bad request, and `mcp_sessions_active 1`:
   ```bash
   curl -s 'http://127.0.0.1:4771/metrics' | grep -E '^mcp_(tool_calls_total|http_requests_total|sessions_active)' | grep -v ' 0$'
   ```
6. **Tab 2:** send 50 more made-up tool names, then count the `other` series. Expect `other` error 51, and no `made_up` anywhere in the output:
   ```bash
   for i in $(seq 1 50); do curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"made_up_tool_$i\",\"arguments\":{}}}"; done
   ```
   ```bash
   curl -s 'http://127.0.0.1:4771/metrics' | grep -E 'tool="other"' ; curl -s 'http://127.0.0.1:4771/metrics' | grep -c made_up
   ```
7. **Tab 2:** check that `/metrics` is not on the MCP port. Expect `404`, and then `404` for the admin port's `/mcp`:
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:4785/metrics'
   ```
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:4771/mcp'
   ```
8. **Docker: start the stack.** Docker must be running, and the build from step 1 must be current. If you have your own server on port 4771, stop it first. Expect `Healthy` for redis, issuer, server-a, server-b and proxy:
   ```bash
   docker compose -f docker/compose.scale.yml up -d --wait
   ```
9. **Docker: make calls through the proxy.** Auth is on in this stack, so get a token first. Expect a number near 600, then a UUID, then `200` five times (four `add` calls and the `divide`) and `403` for the made-up name:
   ```bash
   TOKEN=$(docker compose -f docker/compose.scale.yml exec -T issuer node packages/server/build/auth/issuer-cli.js token --sub alice --scope "mcp:tools weather:use"); echo ${#TOKEN}
   ```
   ```bash
   H=(-H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
   ```
   ```bash
   SID=$(curl -si -X POST 'http://localhost:4790/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
   ```
   ```bash
   curl -s -o /dev/null -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
   ```
   ```bash
   for body in '{"name":"add","arguments":{"a":2,"b":3}}' '{"name":"add","arguments":{"a":1,"b":1}}' '{"name":"add","arguments":{"a":4,"b":4}}' '{"name":"add","arguments":{"a":5,"b":5}}' '{"name":"divide","arguments":{"a":1,"b":0}}' '{"name":"made_up_tool_1","arguments":{}}'; do curl -s -o /dev/null -w '%{http_code}\n' -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":$body}"; done
   ```
10. **Docker: read the counts inside each server.** The admin port is not published, so ask from inside. nginx may send everything to one server, so look at both. Added together, expect `add` ok 4, `divide` error 1, a `forbidden` refusal of 1, and `POST` `2xx` 7 (`initialize`, `initialized` and five tool calls). `mcp_sessions_active 1` is on the server that holds the session:
    ```bash
    for s in server-a server-b; do echo "== $s"; docker compose -f docker/compose.scale.yml exec -T $s wget -qO- 'http://127.0.0.1:4771/metrics' | grep -E '^mcp_(tool_calls_total|http_requests_total|sessions_active|refusals_total)' | grep -v ' 0$'; done
    ```
11. **Docker: `/metrics` is private.** From the Mac, port 4771 is not published, so expect `000`. Through the proxy, `/metrics` is not an MCP path, so expect `404`:
    ```bash
    curl -s -m 2 -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:4771/metrics'
    ```
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' 'http://localhost:4790/metrics'
    ```
12. **Docker: a failover is counted.** Run the kill test. Expect six `PASS` lines and `KILL TEST PASSED`. Then read the counts again. The instance that survived shows `mcp_session_rebuilds_total 1` and a `get_home_weather` call. The instance the test stopped and restarted shows nothing, because its counters started again at 0:
    ```bash
    node docker/kill-test.mjs
    ```
    ```bash
    for s in server-a server-b; do echo "== $s"; docker compose -f docker/compose.scale.yml exec -T $s wget -qO- 'http://127.0.0.1:4771/metrics' | grep -E '^mcp_(session_rebuilds_total|tool_calls_total|sessions_active)' | grep -v ' 0$'; done
    ```
13. **Docker: clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```

## 12.4 Traces

### What

This step brings six packages, 18 imported names and several new terms (trace, span, parent, link, exporter and others). Each one is explained, with what it is for and where it is used, under [New packages](#new-packages-124) and [New names and terms](#new-names-and-terms-124).

- **`src/tracing.ts` (new):** starts OpenTelemetry when asked, and wraps two places in a **span** (one timed step of a request):

  | Span | Made where | Name | Kind | Attributes |
  |---|---|---|---|---|
  | One HTTP request | the request middleware in `http.ts` | `POST /mcp`. A path or method we do not know is left out of the name | `SERVER` | `http.request.method`, `http.route` (only for `/mcp`), `http.response.status_code` |
  | One tool call | the audit wrapper in `audit.ts`, around the handler | `tools/call add`. Just `tools/call` for a name that is not one of ours | `SERVER` | `mcp.method.name`, `gen_ai.operation.name`, `gen_ai.tool.name`, `mcp.session.id`, `jsonrpc.request.id`, and `error.type` and `rpc.status_code` when the call failed |

- **Three new settings**, checked at startup in `config.ts` like the others. They use OpenTelemetry's own variable names, so an operator's existing knowledge applies:

  | Setting | Default | Meaning |
  |---|---|---|
  | `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Where to send spans, as an `http(s)` address such as `http://localhost:4318`. **Unset means tracing is off and no OpenTelemetry code runs.** An address with a user name or password is refused, because the address is printed in a log line. Credentials go in `OTEL_EXPORTER_OTLP_HEADERS`, which the exporter reads itself |
  | `OTEL_SERVICE_NAME` | `mcp-explorer-server` | The `service.name` every span carries |
  | `OTEL_BSP_SCHEDULE_DELAY` | `5000` | Milliseconds that finished spans wait before they are sent in a batch |

- **Log lines carry the ids.** A line written inside a span has `trace_id` and `span_id` next to `req` and `session`, and the audit line for a call has `trace_id`. So a log line and the span for the same moment can be found from each other.
- **Spans are sent when the server stops.** `shutdown()` now waits up to 3 seconds to send what is still in the batch, so the last requests before a restart are not lost. (12.5 moved this to after the drain.)
- **`docker/compose.tracing.yml` (new):** an overlay for the scale stack. It adds a Jaeger container (the trace viewer) and turns tracing on for both servers. It is a separate file, so the plain stack and the kill test are unchanged.
- **Not changed:** what a client sees on `/mcp`, the auth guards, the stores, and any log line when no endpoint is set.

### Why

- **Logs, metrics and traces answer different questions.** A log says what happened. A metric says how often. A trace says where the time of **one** request went, as a tree of timed steps with one shared id.
- **A caller's trace can continue through us.** An MCP client that traces its own work sends `traceparent` in the request's `params._meta`, as the OpenTelemetry MCP conventions say. Our tool span then joins the caller's trace, so one trace can cover the client and the server.
- **Today there are two spans, so a trace shows less than you may expect.** It says which instance served the call, how long the tool took, and that the HTTP part was quick. It does not yet show where time went inside a tool, such as the weather API or Redis. That would need more spans (see Known limits). What it already gives is the link: the same ids sit on the log lines.
- **Off by default, and a no-op when off.** With the endpoint unset, `startTracing` returns nothing, no SDK is created, and the two wrappers call the code they wrap and nothing more. A laptop run is unchanged.

### How

```mermaid
flowchart LR
  C["Client<br/>traceparent in the header or in params._meta"] --> MW["Request middleware<br/>traceRequest: span POST /mcp"]
  MW --> SDK["MCP SDK<br/>runs the tools/call handler"]
  SDK --> AU["Audit wrapper<br/>traceToolCall: span tools/call add"]
  AU --> T["The tool"]
  MW --> L["Log lines and the audit line<br/>read the active span"]
  AU --> L
  MW -- finished spans --> B["Batch processor"]
  AU -- finished spans --> B
  B --> X["OTLP exporter<br/>POST /v1/traces"]
  X --> J["Jaeger or any collector"]
```

1. **Off unless asked.** `startTracing()` returns `undefined` when there is no endpoint, and the global OpenTelemetry API stays its built-in no-op. `traceRequest` and `traceToolCall` begin with `if (!enabled)` and then just call what they wrap.
2. **Three global hooks when on.** The **context manager** keeps "the active span" across awaits (it is built on `AsyncLocalStorage`, like our request context from 12.1). The **propagator** reads `traceparent`. The **tracer provider** makes real spans. A **resource** says which service and instance the spans come from (`service.name`, and `service.instance.id`, which is the same value the log lines carry as `instance`).
3. **The request span.** The middleware reads the request's `traceparent` header. If it is valid, the span continues that trace. If it is missing or malformed, the span starts a new one. Only a `5xx` marks the span as an error: a `401` or `404` is the caller's doing. The request line is logged inside the span, so it carries the span's ids.
4. **The tool span, and its parent.** The OpenTelemetry MCP conventions say the context in `params._meta` is the parent, and the current context (here the HTTP request span) is attached as a **link**, because the two are independent: one HTTP request can carry several MCP calls. So:
   - a valid `_meta.traceparent` is the parent, and the request span becomes a link;
   - without one, the request span is the parent (the plan's "else the HTTP header");
   - a malformed `traceparent` is ignored.
5. **The tool span's name and attributes.** The tool name goes in the name and in `gen_ai.tool.name` only when it is one of ours (`toolLabel()` from 12.3, the same allow-list as the metric label). A caller can send any name, and an unbounded span name is a problem for a trace backend as an unbounded label is for metrics. **Never recorded:** the tool's arguments and result (they are opt-in in the conventions and can hold locations or paths), the caller's `sub`, the client address, and an error's message or stack.
6. **Errors on the tool span.** A tool that reports `isError` gets `error.type = tool_error` and status `ERROR`. A thrown JSON-RPC error records `rpc.status_code`. Codes the conventions call the caller's fault (`-32700`, `-32600`, `-32601`, `-32602` and `-32002`, which includes an unknown tool) are not marked as errors. Any other code, or a plain exception, gets `error.type` and status `ERROR`. The status has no description, because an error text can carry what the caller sent.
7. **Ids on log lines.** `activeTrace()` in `log.ts` reads the active span. Every line the logger writes inside a span gets `trace_id` and `span_id`, and the inner span wins, so a line inside a tool call carries the tool span's id. `auditEvent()` does the same for `trace_id`. Outside any span, nothing is added.
8. **Sending.** Finished spans go to a **batch processor**, which sends them every `OTEL_BSP_SCHEDULE_DELAY` milliseconds to the OTLP exporter. The exporter posts JSON to `<endpoint>/v1/traces`. A failed send is reported through OpenTelemetry's own diagnostics channel, which is silent until a logger is attached, so `tracing.ts` attaches one: it prints at most one `tracing: …` warning a minute. A collector that is down does not slow or break requests.
9. **On stop.** `shutdown()` calls the tracer's `shutdown()` (which sends the rest of the batch) and waits at most 3 seconds, so a collector that is down cannot hold the process open.
10. **Compose.** `docker/compose.tracing.yml` adds `jaegertracing/jaeger:2.23.0` and gives both servers the endpoint `http://jaeger:4318`, a 1-second batch delay and the service name. Only the viewer's port, 16686, is published.

**How this differs from the plan** (the plan's D9 and D10 are updated):
- **The packages.** The plan named `@opentelemetry/sdk-trace-node` 2.12.0. `npm view` marks it deprecated ("Use @opentelemetry/sdk-trace package"), and the exporter itself depends on `@opentelemetry/sdk-trace` 3.1.1, so that is the one used. That package has no Node-specific setup, so the context manager and the propagator come from two more packages, and the resource from a sixth. See New packages.
- **Where the conventions are.** The plan read them on opentelemetry.io. That page now says "Moved: Generative AI semantic conventions", and they live in the repository `open-telemetry/semantic-conventions-genai` (files `model/mcp/spans.yaml` and `docs/gen-ai/mcp.md`). I read them there on 2026-11-29. The span is still in **Development** status, so names may change; `tracing.ts` pins what it used in a comment.
- **The parent.** The plan said "from `_meta.traceparent` when present, else from the HTTP `traceparent` header". The conventions add that the current HTTP context is attached as a link when `_meta` is used, so the code does that.
- **Extra attributes.** `gen_ai.operation.name` (`execute_tool`) and `jsonrpc.request.id` are added, because the conventions recommend them. Not added: `mcp.protocol.version`, `network.*` and the client address.
- **Two more settings than the plan named.** `OTEL_SERVICE_NAME` and `OTEL_BSP_SCHEDULE_DELAY`, with the standard OpenTelemetry names.
- **The flush on stop** was in 12.5 in the plan. It is here because a batch that is never sent loses the last spans, and 12.5 folded it into the drain.

### Example, from a real run

The Compose scale stack with the tracing overlay (auth on, two servers behind the nginx proxy, Jaeger as the backend). I opened a session through the proxy, then made three calls: `add` with a trace context in `params._meta`, `divide` by zero, and `add` with no trace context. I read the traces back from Jaeger's API. Ids are shortened with `…`:

```
trace 2bcceb59…   the trace id the client put in params._meta
  tools/call add     SERVER  parent=c34ace2a6bc99fbf (the client's span)
                     LINK -> POST /mcp span ca9cfb6d… of trace 957a11dc…   207µs  UNSET  instance=server-b
      mcp.method.name=tools/call  gen_ai.operation.name=execute_tool  gen_ai.tool.name=add
      mcp.session.id=a9a82062-…   jsonrpc.request.id=2

trace 957a11dc…   the HTTP request that carried that call, in its own trace
  POST /mcp          SERVER  parent=-   6108µs  UNSET  instance=server-b
      http.request.method=POST  http.route=/mcp  http.response.status_code=200

trace 37120e29…   divide by zero, no trace context sent: one trace, two spans
  POST /mcp          SERVER  parent=-                        1815µs  UNSET
  tools/call divide  SERVER  parent=f7099d7b… (POST /mcp)     230µs  ERROR  error.type=tool_error
```

- **The trace the client sent is the tool span's trace**, and the HTTP request span that carried it is a different trace that the tool span links to. That is the conventions' rule, and it worked through nginx and OTLP.
- **Without a trace context, the tool span is a child of the request span**, in one trace.
- **A tool that reports an error** makes its span `ERROR` with `error.type=tool_error`. The HTTP request span stays `UNSET`, because the answer was `200`.
- **`instance`** is `server-a` or `server-b`, the `INSTANCE_ID` from Compose, so one trace shows which instance served the call.
- **Log lines match the spans.** A request line on `server-a` reads `POST /mcp 200 5ms req=d0b1f93e session=a9a82062-… sub=alice trace_id=a2c4f393… span_id=0eeeda85878ac496 instance=server-a`, and Jaeger's `POST /mcp` span in trace `a2c4f393…` has span id `0eeeda85878ac496`. The audit line for the `_meta` call has `"trace_id":"2bcceb59…"`.
- **The HTTP `traceparent` header** is continued the same way: a request that carried one is in the caller's trace, with a parent span id set.
- **Sizes:** the `add` tool span took about 0.2 to 0.6 ms. The first `POST /mcp` of a session, which creates it, took 29 ms.

### Proof

- **35 new tests.** 32 are in [`test/tracing.test.ts`](../../packages/server/test/tracing.test.ts), 1 in `log.test.ts` and 2 in `config.test.ts`. None needs Redis.
  - **2 with tracing off:** `startTracing` returns nothing, the global API is the no-op, and the two wrappers just run what they wrap. And `tracesUrl` adds `/v1/traces` once.
  - **13 on the tool span, in process.** The real MCP client and server are joined in memory and the SDK's own in-memory exporter catches the spans. They cover the name, kind and attributes, no argument or result anywhere on the span, `_meta.traceparent` reaching the handler and becoming the parent, the request span as the parent when there is no `_meta`, `_meta` as the parent with the request span as a link, a `-00` flag recording nothing, a malformed `traceparent` ignored, an unknown tool name kept out of the span, `isError`, the caller's-fault codes, a thrown error recorded by class name only, and the audit line carrying the trace id.
  - **7 on the request span:** name and status, only a `5xx` is an error, a made-up path or method never in the name, the caller's `traceparent` header continued (and not when it is `-00`), a new trace when there is none, and a thrown error recorded by class name only.
  - **3 on log lines inside a span, plus 1 in `log.test.ts`:** the ids on a line and the inner span winning, the text format, and a `detached` line carrying no ids.
  - **7 against the real compiled server and a fake collector.** The spans arrive over OTLP/HTTP JSON at `/v1/traces` with the right service and instance and parents; an HTTP `traceparent` is continued; the log lines and the audit line carry the ids of the spans that were sent; the argument values, the weather text and a made-up tool name are in nothing the collector received; spans still waiting in a batch of a minute are sent when the server is stopped; a collector that is down does not break requests, warns once as one short line without request ids, and does not hold the stop; and with no endpoint there is no start-up line, no ids and nothing sent.
  - **2 on settings:** the three variables and their checks, and a user name or password in the address refused and never printed.
- **Mutation checks: 20 breaks.** I broke the code 16 ways, then 4 more for the `detached` fix, rebuilt each time and ran the files. Each break made the tests I expected fail, and the files were restored from a copy with matching checksums:

  | Break | Tests that failed |
  |---|---|
  | Ignore `_meta.traceparent` | 7 |
  | Never attach the request span as a link | 3 |
  | Put any tool name in the span name | 2 |
  | Record the tool arguments as an attribute | 2 |
  | Record the exception (message and stack) | 1 |
  | Do not flush the tracer on shutdown | 1 |
  | Do not attach the diagnostics logger | 1 |
  | Create the SDK with no endpoint | 3 |
  | Leave the ids off log lines | 3 |
  | Leave the trace id off the audit line | 2 |
  | Treat every 4xx as a server error | 1 |
  | Put the raw path in the request span name | 1 |
  | Put the raw method in the request span | 1 |
  | Ignore the caller's `traceparent` header | 2 |
  | Never mark a tool that reports `isError` | 1 |
  | Treat every JSON-RPC error as the server's fault | 1 |
  | `detached` still wears the request context | 2 |
  | `detached` still wears the trace ids | 1 |
  | The exporter warning is not detached | 1 |
  | The exporter warning is the raw JSON dump | 1 |

- **Three mistakes of mine, found and fixed.**
  - **A bad endpoint crashed the check.** A config test sent `not a url`, and my "no user name or password" check threw a `TypeError` (a stack trace at start-up) instead of reporting it. It now cannot throw.
  - **The export warning was noisy and wore the wrong ids.** The tests passed, and Docker showed the problem. With Jaeger stopped, the warning printed the exporter's whole JSON error with its stack, and it carried the `req`, `session`, `sub` and `trace_id` of an unrelated request, because the exporter's timers inherited that request's context. It is now one short line and `detached` from any request.
  - **My first "collector down" check in Docker never ran.** A shell variable holding the compose command did not split into words in zsh, so Jaeger was never stopped and the calls looked fine. I redid it with a function.
- **No flakiness:** 8 of 8 parallel runs of the tracing file (31 tests at that point) passed.
- **Full suite:** `pnpm test` gave 399 passed and 24 skipped without Redis, and 423 of 423 with `REDIS_URL` set (Redis 7). That is 35 more than after 12.3 (364 passed and 24 skipped; 388 of 388). `pnpm install --frozen-lockfile` reports the lockfile up to date, and `pnpm typecheck` is clean.
- **By hand, in zsh, with the commands of the test steps below.** A local server sending to a tiny collector: the spans arrived, and the audit line carried the trace id I had sent in `_meta`. The Docker steps against Jaeger: all 8 spans of the 5 requests were stored, with parents, the link, `tool_error` and the instance.
- **In Docker** (six containers: Redis, issuer, two servers, nginx and Jaeger):
  - **Compose:** `up --wait` returned with everything healthy, and the overlay sent spans from both servers over the Compose network to `jaeger:4318`.
  - **Traces:** I read them back from Jaeger's `/api/v3`. A header `traceparent` through nginx was continued, a `_meta` one became the tool span's parent with a link to the request span, and a call with no context was one trace of two spans. See the example above.
  - **Log lines and spans match.** A request line's `trace_id` and `span_id` were the ids Jaeger stored for that span, and the audit line had the trace id of the `_meta` call.
  - **A stopped collector:** five more calls all answered `200`, and each server printed one short `tracing: getaddrinfo ENOTFOUND jaeger` line.
  - **The kill test passed once with Jaeger running, and 3 of 3 on the plain stack (no overlay). With Jaeger stopped it failed in 5 of 5 runs** (`502` or `504` after the owner was stopped). The cause is the proxy and not tracing, and it is in Known limits: nginx looks up the instance names once, and stopping Jaeger freed an address that a restarted server then took. *Fixed in [12.6](#126-the-proxy-finds-the-servers-by-name-on-every-request): the kill test passes with Jaeger stopped.*

### Known limits

- **Two spans, so nothing is shown below the tool.** The weather fetch, Redis commands and the stores are not spans. A slow `get_weather_batch` shows as one long tool span, and you cannot see which part was slow. They would each need a manual span. Automatic instrumentation was avoided on purpose (D9), and I did not try it on this ESM package, so the plan's note that it needs extra set-up is still from memory.
- **Only `tools/call` gets an MCP span.** `initialize`, `tools/list`, prompts and resources have the HTTP request span only, because only the audit wrapper's one handler is wrapped. The stdio server has no spans at all (it has no audit wrapper).
- **A refused call has no tool span.** A `401` or `403` is answered before the handler, so it has the request span only. I read this from the code and did not test it.
- **The request span ends when the response is created, not when a streamed answer ends.** The same limit as the HTTP duration metric in 12.3. The tool span carries the real time.
- **Spans live in a per-process batch.** A hard kill (`SIGKILL`, a crash, the machine dying) loses up to `OTEL_BSP_SCHEDULE_DELAY` milliseconds of them, and the queue holds 2048 spans before it drops new ones (the SDK default). On `SIGTERM` the server sends what is left within 3 seconds, and gives up after that so a down collector cannot hold the stop.
- **No sampling policy.** The SDK default applies: every new trace is recorded, and a trace that continues a caller's follows the caller's sampled flag, so `traceparent` ending in `-00` records nothing (a test shows it). That is fine for a development stack. A busy service would want sampling, which is out of scope.
- **Only `traceparent` and `tracestate` are read.** `baggage` is not used.
- **The conventions are in Development status.** Names may change. Not recorded: `mcp.protocol.version`, the `network.*` attributes, the client address, and the caller's `sub`. `mcp.session.id` is recorded, so anyone who can read the traces can read session ids. They cannot use one without the caller's token, because of the owner check from Stage 11.
- **The exporter's own variables are not validated.** `OTEL_EXPORTER_OTLP_HEADERS`, `_TIMEOUT`, `_COMPRESSION` and the certificate settings are read by the exporter from the environment, so a mistake in them is not caught at start-up.
- **One warning a minute, for any tracing problem.** A second kind of problem inside that minute is not printed.
- **Not run:** Jaeger's UI in a browser (I read its API), a real MCP client that puts `traceparent` in `_meta` (I sent it by hand, and I do not know whether Cursor or the Inspector do), a collector that needs auth headers, and a stateless-mode server with tracing.
- **Stopping Jaeger broke the proxy's failover, and the cause is nginx, not tracing.** *Fixed in [12.6](#126-the-proxy-finds-the-servers-by-name-on-every-request); what follows is what I found in 12.4, before the fix.* nginx looks up `server-a` and `server-b` once, when it starts, and keeps those addresses. A restarted container is given an address from the free ones on the network. With Jaeger stopped, its address was free, and the kill test's restart of the survivor took it, so nginx kept sending to addresses that now belonged to other containers. I saw this only with Jaeger, and I did not try stopping other containers. I compared the addresses: nginx's error log showed `172.23.0.5` and `172.23.0.6`, while `server-b` was at `172.23.0.3` and `server-a` at `172.23.0.5`. Every request timed out while connecting (`504` or `502`). It is not a tracing problem, and a stopped collector does not break requests (five calls answered `200`). Restarting the proxy (`docker compose -f docker/compose.scale.yml restart proxy`) makes nginx read the names again, but I did not try it, and the kill test restarts a server itself, so it may meet the problem again. The test steps below avoid it by running the kill test **before** stopping Jaeger. A real fix needs nginx to look the names up again on its own, which I did not try.
- **Jaeger v2.23 has no `/api/traces`.** Its API is under `/api/v3`, needs a time range, and answers in OTLP JSON. The overlay publishes only the UI port 16686, which serves both. Traces are kept in memory, so `down` forgets them, and the image (about 55 MB) is pulled the first time you use the overlay.
- **The import cost** (about 50 ms) is paid by the stdio server too, because `audit.ts` imports `tracing.ts`.

### New packages (12.4)

| Package | Version | What it is | Why we use it | Where |
|---|---|---|---|---|
| `@opentelemetry/api` | 1.10.0 | The stable interface that code writes against to make spans: `trace`, `context`, `propagation` and friends. On its own it does nothing: until an SDK is registered, every call is a no-op. | So `log.ts`, `audit.ts` and the two wrappers can ask for "the active span" without caring whether tracing is on. `@prometheus-io/client` (12.3) already depends on it, so it was in the tree. | `src/tracing.ts`, `src/log.ts` |
| `@opentelemetry/sdk-trace` | 3.1.1 | The implementation of that API for traces: `TracerProvider` (makes tracers), span processors (what happens to a finished span), samplers, and an in-memory exporter for tests. | It makes spans real and batches them. It replaces `@opentelemetry/sdk-trace-node` and `sdk-trace-base`, which npm marks deprecated. | `src/tracing.ts`, and the tests |
| `@opentelemetry/exporter-trace-otlp-http` | 0.301.2 | Sends finished spans to a collector over **OTLP** (the OpenTelemetry protocol) on HTTP, as JSON. | Jaeger and most collectors accept OTLP/HTTP, so nothing extra is needed on their side. It is a 0.x version, so its API can change between minor versions: it is pinned exactly. | `src/tracing.ts` |
| `@opentelemetry/context-async-hooks` | 3.1.1 | The **context manager** built on `AsyncLocalStorage`: it keeps "the active span" across awaits, timers and promise chains. | Without one, the active span is lost at the first `await`: the tool span would not find the request span, and log lines would have no ids. | `src/tracing.ts` |
| `@opentelemetry/core` | 3.1.1 | Shared parts of the SDK. We use one: `W3CTraceContextPropagator`, which reads and writes the `traceparent` and `tracestate` headers. | It is the standard parser for `traceparent`, both for the HTTP header and for the one in `params._meta`. | `src/tracing.ts` |
| `@opentelemetry/resources` | 3.1.1 | Describes the thing that produces the telemetry. `resourceFromAttributes()` builds that description from key-value pairs. | It puts `service.name` and `service.instance.id` on every span, so a backend shows which service and instance each one came from. | `src/tracing.ts` |

- **Why six, not three.** The plan listed three. The new `sdk-trace` is not Node-specific, so the context manager, the propagator and the resource each come from a sibling package. pnpm will not let a file import a package that is only a dependency of another package, so all six are listed in `packages/server/package.json`, at exact versions.
- **Versions** come from `npm view` on 2026-11-29.
- **Node 22.15 or newer.** The `engines` field of `sdk-trace`, the exporter, `core`, `resources` and `context-async-hooks` says `>=22.15.0`. CI pins 24.22.2 and your default Node 22.23.4 qualifies. The Node 20.19.5 on this machine does not.
- **The cost.** The exporter is pre-1.0. Importing all six took about 50 ms when warm (`api` about 10 ms, `sdk-trace` with its siblings about 25 ms, the exporter about 20 ms). That is paid even with tracing off, because `audit.ts` imports `tracing.ts`, and so the stdio server loads them too.
- **What the packages depend on:** `sdk-trace` needs `core`, `resources` and `@opentelemetry/semantic-conventions`; the exporter needs `sdk-trace` and two OTLP packages.

### New names and terms (12.4)

**The import lines.** Everything this step takes from the packages is in these six lines of [`src/tracing.ts`](../../packages/server/src/tracing.ts), plus one line in [`src/log.ts`](../../packages/server/src/log.ts):

```ts
import { context, diag, DiagLogLevel, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Link } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, SimpleSpanProcessor, TracerProvider, type SpanExporter } from '@opentelemetry/sdk-trace';
// log.ts:
import { isSpanContextValid, trace } from '@opentelemetry/api';
```

| Name | From | What it is | What we use it for |
|---|---|---|---|
| `trace` | api | The entry point for spans. `trace.getTracer(name)` gives a tracer that makes spans, `trace.getActiveSpan()` the span running now, `trace.setSpan(ctx, span)` a context with that span in it, and `trace.getSpanContext(ctx)` the ids inside a context. | Everywhere: to start the two spans, to read the active one for log lines, and `setGlobalTracerProvider` and `disable()` to switch tracing on and off. |
| `context` | api | The holder of "what is active now". `context.active()` is the current context, and `context.with(ctx, fn)` runs `fn` with `ctx` active. | `traceRequest` and `traceToolCall` run the wrapped code inside `context.with(...)`, so everything it awaits sees the new span as active. |
| `propagation` | api | Reads trace context out of a carrier and writes it back. `propagation.extract(ctx, carrier)` takes a plain object, such as the request headers or `params._meta`, and returns a context holding the remote span. | To read `traceparent` from the HTTP headers and from `_meta`. If the value is missing or malformed, it returns the context it was given, which is how the code tells "no valid parent". |
| `ROOT_CONTEXT` | api | The empty context: nothing is active in it. | The base for `extract`, so a parent read from a request is never mixed with whatever happens to be active. |
| `SpanKind` | api | What role the span plays. `SERVER` means "this span is the handling of a request that came from outside". | Both spans are `SERVER`. The conventions say an MCP server span is `SERVER`. |
| `SpanStatusCode` | api | `UNSET` (the default: nothing to say), `OK` or `ERROR`. | We only ever set `ERROR`, and never give it a description. |
| `diag`, `DiagLogLevel` | api | OpenTelemetry's own internal log channel, and its levels. It is silent until a logger is attached. | `attachDiagnostics()` attaches one at level `WARN`, so a failed export reaches our log as `tracing: …`, at most once a minute. |
| `type Link` | api | A pointer from one span to another span that is not its parent. | The tool span links to the HTTP request span when the client's trace is its parent. |
| `isSpanContextValid` | api | True when a span's ids are real. The no-op span has all-zero ids. | `activeTrace()` in `log.ts`: it adds ids to a line only when they are real. |
| `AsyncLocalStorageContextManager` | context-async-hooks | The context manager. `.enable()` makes it ready, and `context.setGlobalContextManager()` installs it. | It is what makes the active span survive `await`. |
| `W3CTraceContextPropagator` | core | The propagator for the W3C Trace Context format: `traceparent` and `tracestate`. | `propagation.setGlobalPropagator(new W3CTraceContextPropagator())`. Baggage, the other W3C header, is not used. |
| `OTLPTraceExporter` | exporter | The exporter that posts spans as JSON. We pass it `url: <endpoint>/v1/traces`. It also reads `OTEL_EXPORTER_OTLP_HEADERS`, `_TIMEOUT` and a few more from the environment itself. | The real send path, behind the batch processor. |
| `resourceFromAttributes` | resources | Builds a resource from key-value pairs. | `service.name` and `service.instance.id`. |
| `BatchSpanProcessor` | sdk-trace | Collects finished spans and sends them in batches. The defaults, from its source: a queue of 2048 spans (more are dropped), batches of up to 512, one send every 5000 ms, and a send that is cancelled after 30 s. | The processor for real runs. We set only the delay (`OTEL_BSP_SCHEDULE_DELAY`). |
| `SimpleSpanProcessor` | sdk-trace | Sends each span at once, when it ends. | Only with the test exporter, so a test can read spans without waiting. |
| `TracerProvider` | sdk-trace | The object that makes tracers. We give it a resource and a processor. Its default **sampler** is "parent-based, always on": a new trace is always recorded, and a trace that continues a caller's follows the caller's sampled flag. | The one provider for the process, registered as the global one. |
| `type SpanExporter` | sdk-trace | The interface an exporter implements: `export(spans, callback)` and `shutdown()`. | The type of the test hook in `startTracing({ exporter })`. The tests pass the SDK's `InMemorySpanExporter`. |

**Terms and names of our own:**

| Term | What it is | Why it is here |
|---|---|---|
| **Trace** | Everything that happened for one request, as a tree of spans that share one **trace id** (32 hex digits). | The unit you look up in Jaeger. |
| **Span** | One timed step: a name, a start and an end, a **span id** (16 hex digits), the id of its parent, and **attributes** (key-value facts). | We make two kinds: the HTTP request and the tool call. |
| **Parent, child and link** | A child span points at its parent, which is how a tree is built. A link points at another span that is related but not the parent. | The tool span's parent is the client's trace when `_meta` has one, and the request span is then a link. |
| **`traceparent`** | The W3C Trace Context header: `00-<trace id>-<parent span id>-<flags>`, for example `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`. The last two digits are flags, and `01` means "sampled". | How a caller hands its trace to us. |
| **`params._meta` and SEP-414** | `_meta` is the free-form object an MCP request can carry in `params`. SEP-414 is the MCP proposal that puts `traceparent`, `tracestate` and `baggage` in it, unprefixed. | Over HTTP the header covers only the HTTP request, not each MCP call inside it, so MCP clients put the context in `_meta` too. |
| **OTLP, collector and backend** | OTLP is the protocol spans travel in. A collector or backend (here Jaeger) receives, stores and shows them. | Jaeger is the viewer in the Compose overlay. Any OTLP/HTTP receiver works. |
| **Exporter and processor** | The processor decides when a finished span is sent (batched, or at once). The exporter knows how (OTLP over HTTP, or in memory for tests). | Two small objects behind one `TracerProvider`. |
| **Context manager and propagator** | The context manager keeps "the active span" across async calls. The propagator turns a header into a context, and back. | Two of the three global hooks `startTracing` installs. The third is the provider. |
| **Resource** | Facts about the thing producing spans: here the service name and the instance id. | Every span carries them, so you can filter by instance. |
| **No-op API** | With no SDK registered, every OpenTelemetry call does nothing and returns an empty span. | It is why tracing off costs almost nothing, and why `log.ts` can ask for the active span all the time. |
| **Semantic conventions** | The agreed names for spans and attributes, such as `mcp.method.name`. The MCP ones are in **Development** status. | So any backend that knows them can show an MCP call properly. `tracing.ts` pins what it used. |
| **`startTracing()`** ([tracing.ts](../../packages/server/src/tracing.ts)) | Starts the SDK and returns `{ forceFlush, shutdown }`, or `undefined` when there is no endpoint (and no test exporter). `shutdown(budgetMs)` waits at most that long, then removes the global hooks. | Called once in `http.ts` at start-up, and again in the tests. |
| **`traceRequest()`** | Runs a function inside the HTTP request span. It gets a `done(status)` function to call once the status is known. | The request middleware in `http.ts`. |
| **`traceToolCall()`** | Runs a function inside the tool-call span, with the rules in How, steps 4 to 6. | The audit wrapper in `audit.ts`. |
| **`tracingEnabled()` and `tracesUrl()`** | Whether the SDK is on, and `<endpoint>/v1/traces` with a trailing slash handled. | The first is the fast path that makes tracing off free. The second is tested on its own. |
| **`activeTrace()`** ([log.ts](../../packages/server/src/log.ts)) | Returns `{ trace_id, span_id }` for the span running now, or nothing. | The logger and the audit line use it. |
| **`CALLER_FAULT_CODES`** | The JSON-RPC error codes the conventions say are not the server's fault. | So an unknown tool, bad arguments and similar are not red in a trace. |
| **`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `OTEL_BSP_SCHEDULE_DELAY`** | The three settings. `BSP` stands for "batch span processor". | Standard OpenTelemetry names, checked in `config.ts`. |

### Test it yourself (12.4)

Use three terminal tabs for steps 3 to 10 (tab R for the collector, tab 1 for the server, tab 2 for `curl`), on Node 24 (`nvm use 24.22.2`), from the repo root. Steps 11 to 17 use Docker and one tab. I ran each step's commands in zsh, the shell you use. Steps 1 to 10 I ran as written, except that I wrote the server's output straight to a file where the steps pipe it through `tee`. I ran the Docker steps 11 to 14 and 16 as one script of the same commands, and the kill test (step 15) on its own with Jaeger running, where it passed once. I did **not** run steps 11 to 17 in this exact order as one sequence, and I did not open Jaeger's UI (step 14). You have not run any of them yet.

1. **Build.** If `packages/web` stops with a Next.js security notice, run the build again: that has been the cause of the earlier "intermittent" failure, and a second run passed each time.
   ```bash
   pnpm build
   ```
2. **Run the new tests.** The tracing file needs no Redis. Expect `32 passed (32)`. Then the log and config tests: expect `47 passed | 1 skipped (48)`, or `48 passed (48)` with Redis running and `REDIS_URL=redis://localhost:6379` set:
   ```bash
   pnpm exec vitest run packages/server/test/tracing.test.ts
   ```
   ```bash
   pnpm exec vitest run packages/server/test/log.test.ts packages/server/test/config.test.ts
   ```
3. **Tab R:** start a tiny collector that prints every span it receives. It stands in for Jaeger, so no Docker is needed for this part. Expect `collector listening on 4319`:
   ```bash
   node -e "require('http').createServer((q,r)=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>{for(const rs of JSON.parse(b).resourceSpans)for(const sc of rs.scopeSpans)for(const s of sc.spans)console.log(s.name.padEnd(18),'trace',s.traceId,'parent',s.parentSpanId||'-');r.end('{}')})}).listen(4319,'127.0.0.1',()=>console.log('collector listening on 4319'))"
   ```
4. **Tab 1:** start the server with tracing on, and keep a copy of its output. Expect `tracing on, sending spans to http://127.0.0.1:4319 as service mcp-explorer-server instance=<your host name>`, then `server running on http://localhost:4785/mcp (stateful)`:
   ```bash
   MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4319 OTEL_BSP_SCHEDULE_DELAY=200 pnpm start:http 2>&1 | tee /tmp/mcp-12-4.log
   ```
5. **Tab 2:** open a session. Auth is off here, so no token is needed. Set the headers, then get a session id (expect a UUID), then finish the handshake:
   ```bash
   H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
   ```
   ```bash
   SID=$(curl -si -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
   ```
   ```bash
   curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
   ```
6. **Tab 2:** make two calls. The first is `add` with a trace context in `params._meta`, the way an MCP client that traces its own work would send it. Expect `"text":"5"`. The second is `divide` by zero, a tool error, with no trace context:
   ```bash
   curl -s -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add","arguments":{"a":2,"b":3},"_meta":{"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}}}'
   ```
   ```bash
   curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"divide","arguments":{"a":1,"b":0}}}'
   ```
7. **Tab R:** read what the collector printed. Expect six lines (their order may differ): a `POST /mcp` for each request, and the two tool spans. The `tools/call add` line has trace `4bf92f3577b34da6a3ce929d0e0e4736`, the one you sent, and parent `00f067aa0ba902b7`. The `tools/call divide` line has a parent, which is its request's `POST /mcp` span, and it shares its trace id with that `POST /mcp` line:
   ```
   POST /mcp            trace <id> parent -
   tools/call add       trace 4bf92f3577b34da6a3ce929d0e0e4736 parent 00f067aa0ba902b7
   POST /mcp            trace <another id> parent -
   tools/call divide    trace <id of its POST /mcp> parent <that span's id>
   POST /mcp            trace <id of the divide call> parent -
   POST /mcp            trace <id> parent -
   ```
8. **Tab 2:** find the call in the server's output by its trace id. Expect one line, the audit line, with `"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736"` and `"tool":"add"`. The request line for that call is in a different trace, so it is not found by this id. Then count the lines that carry any trace id; expect a small number (I saw 7):
   ```bash
   grep 4bf92f3577b34da6a3ce929d0e0e4736 /tmp/mcp-12-4.log
   ```
   ```bash
   grep -c trace_id /tmp/mcp-12-4.log
   ```
9. **Tracing is off by default.** In tab 1 press Ctrl+C, then start the server **without** the endpoint. In tab 2 get a new session id (the header array is still set, so repeat only the second and third commands of step 5), then make the `add` call from step 6 again, `_meta` included. Expect `0` from the `grep`: no `tracing on` line, and no line with an id, even though the call carried a `traceparent`:
   ```bash
   MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http 2>&1 | tee /tmp/mcp-12-4-off.log
   ```
   ```bash
   grep -c -E 'trace_id|tracing on' /tmp/mcp-12-4-off.log
   ```
10. **A bad setting stops the server.** Press Ctrl+C in tab 1 and Ctrl+C in tab R first. Expect `Invalid configuration:` and a line that names `OTEL_EXPORTER_OTLP_ENDPOINT`, and that the `pw` you typed is not printed. Then the second address, which is not `http(s)`. Each exits with `1`:
    ```bash
    OTEL_EXPORTER_OTLP_ENDPOINT=http://user:pw@127.0.0.1:4319 MCP_SERVER_PORT=4785 pnpm start:http
    ```
    ```bash
    OTEL_EXPORTER_OTLP_ENDPOINT=localhost:4319 MCP_SERVER_PORT=4785 pnpm start:http
    ```
11. **Docker: start the stack with the tracing overlay.** Docker must be running, and the build from step 1 must be current. The first time, Docker pulls the Jaeger image (about 55 MB). If you have your own server on port 4771 or 16686, stop it first. Expect `Healthy` for redis, issuer, server-a, server-b, proxy and jaeger:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml up -d --wait
    ```
12. **Docker: make calls through the proxy.** Auth is on in this stack, so get a token first. Expect a number near 600, then a UUID, then `200` three times (the `add` with a trace context, the `divide`, and an `add` with none):
    ```bash
    TOKEN=$(docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml exec -T issuer node packages/server/build/auth/issuer-cli.js token --sub alice --scope "mcp:tools weather:use"); echo ${#TOKEN}
    ```
    ```bash
    H=(-H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
    ```
    ```bash
    SID=$(curl -si -X POST 'http://localhost:4790/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
    ```
    ```bash
    curl -s -o /dev/null -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    ```
    ```bash
    for body in '{"name":"add","arguments":{"a":2,"b":3},"_meta":{"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}}' '{"name":"divide","arguments":{"a":1,"b":0}}' '{"name":"add","arguments":{"a":1,"b":1}}'; do curl -s -o /dev/null -w '%{http_code}\n' -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":$body}"; done
    ```
13. **Docker: read the traces back from Jaeger.** Wait about 3 seconds first: the overlay sends a batch every second. This asks Jaeger's API (under `/api/v3`; the old `/api/traces` is not in this version) for the last hour of the service and prints one line per span: name, trace id, parent, instance. Expect 8 lines for these 5 requests, on `server-a`, `server-b` or both (nginx alternates). Look for `tools/call add` in trace `4bf92f3577b34da6a3ce929d0e0e4736` with parent `00f067aa0ba902b7`, and `tools/call divide` and the other `tools/call add` each sharing a trace id with a `POST /mcp`:
    ```bash
    curl -s "http://localhost:16686/api/v3/traces?query.service_name=mcp-explorer-server&query.start_time_min=$(date -u -v-1H +%Y-%m-%dT%H:%M:%SZ)&query.start_time_max=$(date -u -v+1H +%Y-%m-%dT%H:%M:%SZ)&query.search_depth=50" | jq -r '.result.resourceSpans[] | . as $r | .scopeSpans[].spans[] | [.name, .traceId, (.parentSpanId // "-"), ($r.resource.attributes[] | select(.key=="service.instance.id") | .value.stringValue)] | @tsv'
    ```
14. **Docker: the log lines match the spans.** Expect the audit line of the `add` call with its trace id, from the server that handled it. You can also open Jaeger's UI with `open http://localhost:16686`, pick the service `mcp-explorer-server` and click **Find Traces** (I did not look at the UI myself, only at its API):
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml logs --no-log-prefix server-a server-b | grep 4bf92f3577b34da6a3ce929d0e0e4736
    ```
15. **Docker: the kill test still passes with tracing on.** (Before 12.6 this had to run before Jaeger was stopped, because stopping Jaeger broke it. It no longer does.) Expect six `PASS` lines and `KILL TEST PASSED`. You may also see a line saying a server already holds a live copy and is being restarted; that is normal:
    ```bash
    node docker/kill-test.mjs
    ```
16. **Docker: a collector that is down does not break requests.** Stop Jaeger, make three more calls, and wait for the warning, which can take 10 to 20 seconds because the exporter retries first. Expect `200` three times, and then, from each server that handled a call, **one** short line such as `tracing: getaddrinfo ENOTFOUND jaeger instance=server-a`, with no `req`, `session` or `trace_id` on it. Do not run the kill test after this step:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml stop jaeger
    ```
    ```bash
    for i in 1 2 3; do curl -s -o /dev/null -w '%{http_code}\n' -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"add","arguments":{"a":1,"b":1}}}'; sleep 1.2; done
    ```
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml logs --no-log-prefix server-a server-b | grep 'tracing:'
    ```
17. **Docker: clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml down -v
    ```

## 12.5 Graceful shutdown

### What

This step brings no new package. It does bring new names, from Node and from our own code (`ServerType`, `server.close()`, `closeIdleConnections()`, a "drain", an "in flight" count and others). Each one is explained, with what it is for and where it is used, under [New names and terms (12.5)](#new-names-and-terms-125).

- **`src/drain.ts` (new)** has two small pieces. `createDrain()` counts the requests being answered and can wait until there are none. `closeConnections()` closes the sockets that are left once the server has stopped listening. Neither has a server or Redis in it, so both are tested alone.
- **`shutdown()` in `http.ts` is rewritten.** Stopping the server used to end every running call. Now it waits for them:

  | | 12.4 and earlier | 12.5 |
  |---|---|---|
  | `SIGTERM` or `SIGINT` | Closes every session's transport at once, which ends every running call's answer, then exits | Says "not ready", stops listening, **waits for the running calls** (up to `SHUTDOWN_GRACE_MS`), then closes the streams and sockets, sends the spans, closes Redis and exits |
  | A call that is running | Cut | Finishes, and the client gets its result |
  | A new request after the signal | Served, if its connection was open | Refused with `503`, `Retry-After: 1` and `Connection: close`. A new connection is refused outright |
  | A second signal | Same as the first | Exits `1` at once |
  | Exit code | Always `0` | `0` if nothing was cut, `1` if a call was cut at the limit or a second signal came |

- **One new setting**, checked at startup in `config.ts` like the others:

  | Setting | Default | Meaning |
  |---|---|---|
  | `SHUTDOWN_GRACE_MS` | `8000` | How long a stop signal waits for running calls before it cuts them. `0` means do not wait: a call that is running is cut at once |

- **A request counter in the middleware.** Every request except the standing `GET /mcp` stream is counted from the moment it arrives until the last byte of its answer is sent (or the client goes away).
- **`docker/compose.scale.yml`:** `stop_grace_period: 15s` for the two servers (Docker's default is 10 s), and `OPEN_METEO_URL`, which defaults to the real Open-Meteo and can be pointed at a slow stand-in.
- **`docker/drain-test.mjs` (new):** the Docker test for this step, in the style of the kill test. It starts a slow stand-in for the weather API on your machine, starts a 4-second call through the proxy, stops the instance that is running it, and checks what happened.
- **Not changed:** what a client sees while the server runs normally, `/healthz`, the session records (they stay in Redis), tracing and metrics, and the stdio server, which has no drain.

### Why

- **Every deploy stops instances.** An orchestrator replaces an instance by sending it `SIGTERM`. Without a drain, a client in the middle of a call (a `get_weather_batch` with progress, say) loses it every time. With one, the call returns, and only then does the instance go.
- **Readiness first.** `/readyz` goes `503` as soon as the signal arrives (12.2 built the flag; this step makes it matter), so anything that probes it stops sending traffic while the instance finishes. `/healthz` stays `200`, because failing liveness would get a healthy, draining process killed.
- **Refusing new work is safer than serving it.** After the signal, a request on an already-open connection is refused with `503`. A refused call has done nothing, so the client can retry it on another instance. A call that is accepted now and cut at the limit may have done part of its work. A refusal also keeps the count only going down, so the drain can finish.
- **The standing stream is not a call.** `GET /mcp` stays open until someone ends it. If it counted, every shutdown would wait the whole grace period. It is closed after the running calls are done, and a client reconnects with `Last-Event-ID` (11.3).
- **A limit, because a drain can hang.** A call that never ends must not keep the process alive for ever. At `SHUTDOWN_GRACE_MS` the call is cut and the exit code says so (`1`), so an orchestrator or a person can tell a clean stop from a cut one.
- **A second signal means "now".** Ctrl+C twice in a terminal gives up waiting, as people expect.

### How

```mermaid
sequenceDiagram
  participant O as docker stop
  participant S as Server instance
  participant C as Client with a call running
  participant N as New client
  O->>S: SIGTERM
  S->>S: shuttingDown = true, so /readyz is 503
  S->>S: httpServer.close(): stop listening
  N->>S: a new connection, refused
  Note over S,C: wait until no request is in flight, up to SHUTDOWN_GRACE_MS
  S-->>C: the running call finishes: progress, then the result
  S->>S: close the standing streams (the transports)
  S->>S: close the sockets that are idle now
  S->>S: send the spans still waiting, close Redis
  S-->>O: exit 0 (1 if a call was cut)
```

1. **The signal.** `SIGINT` (Ctrl+C) and `SIGTERM` both call `shutdown(signal)`. The first call sets `shuttingDown = true`. That is the flag `/readyz` reads, so readiness goes `503` at once. A second call finds the flag already set, logs `shutdown: SIGTERM again, exiting now` and exits `1` without cleaning up: the spans still waiting are not sent and Redis is not closed, though the session records stay in Redis.
2. **Stop listening.** `httpServer.close()` refuses new connections and, on Node 24, closes the connections that are idle. A call already running is not touched. The sweeper for idle sessions stops.
3. **Count what is running.** A middleware, registered right after the request log, calls `drain.enter()` when a request arrives and keeps the function it returns. `c.res = afterBody(c.res, leave)` calls that function when the last byte of the answer has been sent or the client has gone away. `afterBody` is the helper in `http.ts` (there since Stage 7, when Hono arrived) that already waits for an answer to finish; 11.2 uses it to save a session's state after a call. The count is of **answers**, and an answer that streams (progress, then the result) is over only at its last byte. `GET /mcp` is left out.
4. **Refuse new work.** The same middleware, once `shuttingDown` is set, answers `503` with `Retry-After: 1` and `Connection: close`, and does not count the request. It sits inside the request log, so the refusal is logged and counted in the metrics like any other `503`.
5. **Wait.** `drain.waitIdle(GRACE_MS)` resolves `true` the moment the count is `0` (at once if it already is), or `false` after the grace period. The log says `shutdown: SIGTERM, waiting up to 8000ms for 1 request(s) in flight` and then either `shutdown: all requests finished after 2982ms` or `shutdown: 8000ms is up, cutting 1 request(s) still running`.
6. **Close the standing streams.** Every live session's transport is closed, with a limit of 2 seconds. This ends the standing `GET` streams, and it ends the answer of any call still running (only possible after the limit). It also logs `session … closed` for each. The session records are not deleted, because `shuttingDown` is set: that is what lets another instance take the sessions over.
7. **Close the sockets.** `closeConnections()` closes the idle connections every 50 milliseconds until Node says every connection has ended, for at most 1.5 seconds. It does this because a connection whose answer has finished stays open for the client's next request (keep-alive), for up to 5 seconds, and waiting for that would hold the shutdown. Whatever is still open after the 1.5 seconds is cut, and `shutdown: some connections were still open, closed them` is logged.
8. **Send the spans and close Redis.** `tracing.shutdown()` (12.4) runs now, so the spans of the calls that were just drained are in the batch it sends. It waits at most 3 seconds. Then Redis is closed.
9. **Exit.** `process.exit(0)` if no call was cut, `process.exit(1)` if one was. The last line is `shutdown: done after 2984ms`, with `, 1 request(s) cut` when it applies.
10. **Docker.** Docker sends `SIGTERM` to the container's main process, which is `node` here, and sends `SIGKILL` after `stop_grace_period`. The slowest possible stop is 8 s (grace) + 2 s (transports) + 1.5 s (sockets) + 3 s (spans) = 14.5 s, which is more than Docker's default of 10 s, so the scale stack sets `stop_grace_period: 15s`. The default is the one Docker documents and I measured it: a container whose process ignores `SIGTERM` took 10.3 seconds to stop.

**How this differs from the plan** (D11 is updated):
- **The refusal is new.** The plan said "stop accepting connections". That closes the listener, but a client with a connection that is already open can still send a request on it. Those are refused too.
- **The held-open stream is closed after the drain, not "at the grace limit".** The plan counted it as something to wait for. It is not counted, so it never makes a shutdown wait.
- **Exit codes.** `SHUTDOWN_GRACE_MS=0` now means "do not wait", so a call that is running is cut and the exit code is `1`. Stage 11's fast exit was `0` in that case.
- **No test-only hook in the server.** The plan left open how to get a slow call. The tests use their own stand-in for the weather API, held back by `delayMs`, and Compose passes `OPEN_METEO_URL` through, so the Docker test does the same.
- **`tracing.ts` and `admin.ts` did not change.** The flush call is where 12.4 put it, and now runs after the drain. `admin.ts` already read `isShuttingDown` from 12.2.

### Example, from a real run

A server on this machine with the admin port on and a stand-in for the weather API that holds every answer for 1 second, so a 4-place `get_weather_batch` takes about 4 seconds. I started the call, sent `SIGTERM` to the server one second later, and probed it while it drained:

```
--- /readyz before:                          {"status":"ready"} [200]
    (a 4-place call is started; one second later: SIGTERM)
--- /readyz while draining:                  {"status":"not ready","reason":"shutting down"} [503]
--- /healthz while draining:                 {"status":"ok"} [200]
--- a new connection to the MCP port:        http 000      (refused)
--- the call's answer:   4 progress messages (P0 done ... P3 done), then
                         {"result":{"content":[{"type":"text","text":"P0: 12.3°C, wind 4.5 km/h\nP1: ..."}],"isError":false}, ... "id":2}
--- exit code:                               0
```

The server's own lines for that run (the session is shortened with `…`, and the `req=`, `session=` and `instance=` tails are left off):

```
[mcp-demo] session eafbf2d5… opened (1 active)
[mcp-demo] POST /mcp 200 12ms
[mcp-demo] POST /mcp 202 1ms
[mcp-demo] POST /mcp 200 6ms
[mcp-demo] shutdown: SIGTERM, waiting up to 8000ms for 1 request(s) in flight
{"type":"audit", ... "tool":"get_weather_batch","decision":"allowed","outcome":"ok","ms":4031}
[mcp-demo] shutdown: all requests finished after 2982ms
[mcp-demo] session eafbf2d5… closed (0 active)
[mcp-demo] shutdown: done after 2984ms
```

- **The drain lasted as long as the call had left.** The signal came about a second into a call of about 4 seconds, and the drain took 2982 ms.
- **The audit line comes before "all requests finished".** The call ended first, and only then did the instance go on.
- **The request line says 6 ms for a 4-second call.** That is the known limit from 12.3: the line is written when the answer starts. The audit line has the real time, `4031`.

The same in Docker, with `node docker/drain-test.mjs` (two servers behind nginx, auth on, the stand-in on this machine):

```
slow weather stand-in on port 4797, 1000 ms per answer
session f298ff72-3c04-4164-9eb8-0a6debbe9c8c opened through the proxy
PASS  found the instance that is running the call  (server-b)
stopping server-b while the call is running ...
PASS  server-b began draining on SIGTERM
PASS  server-b says "shutting down" on /readyz while it drains  (503 {"status":"not ready","reason":"shutting down"})
PASS  a new request through the proxy is answered while server-b drains (by server-a)  (HTTP 200)
PASS  the call finished with every progress message and its result  (4 of 4 progress messages, 4090 ms)
PASS  docker stop returned within Docker's own 10 s default  (3919 ms)
PASS  server-b exited with code 0  (exit code 0)
PASS  server-b's log shows the drain
starting server-b again ...

DRAIN TEST PASSED
```

`docker stop` returned when the call did, 3.9 seconds in, and `server-b` logged `shutdown: SIGTERM, waiting up to 8000ms for 1 request(s) in flight`, `shutdown: all requests finished after 3699ms` and `shutdown: done after 3700ms`. The new request went to `server-a`: nginx opens a new connection for each request, `server-b` had stopped listening, so nginx moved on to the other instance.

### Proof

- **21 new tests, none needs Redis.** 10 are in [`test/drain.test.ts`](../../packages/server/test/drain.test.ts), 9 in [`test/shutdown.test.ts`](../../packages/server/test/shutdown.test.ts), 1 in `config.test.ts` and 1 in `tracing.test.ts`.
  - **7 on `createDrain`:** counting as requests enter and leave; a request left twice counts once (an answer that ends and is then cancelled); idle at once when nothing is in flight; waits for the last request and then says `true`; says `false` when the time runs out; wakes every waiter and forgets one that timed out; usable again after it has gone idle.
  - **3 on `closeConnections`, against plain `node:http`:** a connection that was busy when the listener stopped and is idle now is closed within 2 seconds, with its answer not cut (this is the case the spike found); what is still open at the limit is cut and reported; an HTTP/2 server, which has neither method, does not make it throw.
  - **9 against the real compiled server**, with the weather stand-in held back:
    - a call that is running finishes with every progress message and its result, and the process exits `0`;
    - `/readyz` turns `503 shutting down` while the call is still running, `/healthz` stays `200`, and a new connection is refused (`ECONNREFUSED`);
    - a request on a connection that was already open (the test checks that the socket was reused) gets `503`, `Connection: close` and `Retry-After: 1`, while the long call is not hurt;
    - a call that outlasts a 300 ms grace is cut and the exit code is `1`;
    - a standing `GET` stream does not hold the drain, and is ended;
    - an idle server leaves at once, and does not sit out the 8 s grace;
    - a second signal exits `1` before the call it was waiting for would have ended;
    - `SHUTDOWN_GRACE_MS=0` cuts a running call at once and exits `1`;
    - `SIGINT` drains as well as `SIGTERM`.
  - **1 on the setting:** the default, `0` allowed, an empty value counting as not set, and four bad values reported by name.
  - **1 in the tracing tests:** the span of a call that finishes during the drain is in the batch sent at the stop, with the batch delay at a minute so it could only arrive through the final flush.
- **Mutation checks: 11 breaks.** I broke the code one way at a time, rebuilt, and ran the files that should notice. Each made the tests I expected fail, and the files were restored from a copy with matching checksums:

  | Break | Tests that failed |
  |---|---|
  | No refusal after the signal | 1 |
  | The refusal without `Connection: close` | 1 |
  | A grace period that ran out counted as a clean drain | 2 |
  | Count the standing `GET` stream too | 1 |
  | Count a request only until its answer starts, not until it ends | 8 |
  | No exit on a second signal | 1 |
  | Exit `0` even when a call was cut | 2 |
  | Close the transports before waiting | 6 |
  | `closeConnections` stops closing idle sockets | 1 |
  | A request can leave the count twice | 1 |
  | `waitIdle` never times out | 3 |

- **A spike first.** A throwaway script on Node 24.22.2, with plain `node:http`: after `server.close()` a new connection is refused and a call already running finishes in full, but its keep-alive socket then stays open until the client closes it or the 5 s keep-alive timer does. That is why `closeConnections` closes idle sockets itself.
- **Full suite:** `pnpm test` gave 420 passed and 24 skipped without Redis, and 444 of 444 with `REDIS_URL` set (Redis 7). That is 21 more than after 12.4 (399 passed and 24 skipped; 423 of 423).
- **By hand, with the commands of the test steps below.** A local server and the stand-in: the drain above; a 500 ms grace (`cutting 1 request(s) still running`, exit `1`, the answer had no result); a second `SIGINT` (`SIGINT again, exiting now`, exit `1`); an idle server (`no requests in flight`, `done after 0ms`, exit `0`); and `SHUTDOWN_GRACE_MS=soon` (`Invalid configuration:`, exit `1`).
- **In Docker:**
  - **The drain test passed 2 of 2 runs.** The call ran 4.1 seconds across the signal, `docker stop` took 3.9 seconds, and the container exited `0`.
  - **It can fail.** With `SHUTDOWN_GRACE_MS=0` on both servers, 4 of its 8 checks failed: the call was cut (0 of 4 progress messages, 386 ms), the exit code was `1`, there was no drain in the log, and the `/readyz` question could not be asked because the process was already gone.
  - **The kill test still passes** on the default stack, with the real Open-Meteo (`Dubai: 27.2°C`). Stopping an idle instance now takes no time at all.
- **Docker's default stop timeout is 10 s.** A container whose process ignores `SIGTERM` took 10.3 seconds to stop. The plan had marked this as not re-checked.
- **The flakiness check found two things, one of them mine to fix.** I ran the shutdown, drain and tracing files 8 times at once (52 tests each). The shutdown and drain tests passed in all 8. Two runs failed in one older 12.4 tracing test, for reasons that come from running 8 test suites at once on one machine: in one, another process took the port that the helper had found free (`EADDRINUSE`), and in the other the server took longer than the helper's 10 s to start. The second one showed a bug in the test helper: when the start timed out it gave up without stopping the process it had started, and one such server was left running. I stopped it (I checked its environment first: it was a test server with `VITEST=true`), and the helper now stops the process before it gives up. That is probably where the leftover `build/http.js` processes I mentioned in earlier steps came from. I did not fix the port race.
- **Two mistakes of mine in the tests, found by them.** My first test of the open connection used the same JSON-RPC id (`7`) for two calls in one session. The transport keys its streams by request id, so the shorter call's result ended the longer call's stream too, and the test failed. That was my test's bug, not the server's. The other: I wrote the log-line patterns as if a line ended at the message, and the text format adds an `instance=…` tail.
- **A safety check stopped one command of mine.** My first script for the by-hand cases used `rm -f` on shell variables, and Claude Code's check refused to run it. Nothing ran. I rewrote it so that no file is deleted (each case has its own log, exit-code and answer file), and did not work around the check.

### Known limits

- **A call cut at the limit is lost.** A call that is still running when `SHUTDOWN_GRACE_MS` runs out ends without its result, and the exit code says `1`. The resumable streams of 11.3 replay only events that were stored, so they do not bring a cut call back.
- **A second signal skips the cleanup.** The spans still waiting are not sent, Redis is not closed and the transports are not closed. The session records stay in Redis.
- **The count is of answers, not of handlers.** From reading the code, not from a test: a client that disconnects in the middle of a call makes its answer end, so the count drops, even if the tool is still running. Nobody is waiting for it, but a tool that is still running when the process exits is stopped with it.
- **nginx does not read `/readyz`.** A draining instance is skipped because it refuses the connection, as the Docker test showed, not because nginx knows it is not ready. Open-source nginx has no active health checks. `/readyz` helps Compose and an orchestrator.
- **A client with an open connection gets `503`.** It has to retry. I did not check whether the MCP client of the SDK does that for you, and I did not try Cursor or the Inspector.
- **Outside Compose the stop timeout is yours to set.** The slowest stop is 14.5 s. An orchestrator that waits 10 s then sends `SIGKILL`, which skips the cleanup. Either raise its timeout to 15 s or more, or lower `SHUTDOWN_GRACE_MS`. Stage 13 will set both in its deploy files.
- **There is no metric for the drain,** and no span. The log lines are the only record: how many calls were waited for, how long it took, and how many were cut.
- **`SHUTDOWN_GRACE_MS=0` exits `1` when a call is running.** Stage 11's fast exit exited `0` then. Both cut the call.
- **"Some connections were still open" has never been seen.** The line and the cut that goes with it are tested against a plain `node:http` server, and no real run of the server needed them.
- **HTTP/2 was not run.** The server only speaks HTTP/1.1. The check that the code does not fail on an HTTP/2 server uses a bare `http2.createServer()` object.
- **Not run:** stateless mode with a drain (the counter is app-wide, so I expect it to work), the stdio server (it has no drain, and a stop ends it as before), and a real MCP client reconnecting after a refusal.
- **The Docker test needs `host.docker.internal`.** Docker Desktop resolves it. On Linux it needs an `extra_hosts` entry, which I did not add or try. The test's stand-in listens on all interfaces, so a firewall may ask you to allow it the first time.
- **The Docker test finds the instance by its log.** It counts `POST /mcp 200` lines before and after it starts the call. That depends on the text of the request line.

### New packages (12.5)

None. `src/drain.ts` imports one type, `ServerType`, from `@hono/node-server`, which the project already uses. The tests import Node's own `node:http`, `node:net` and `node:http2`.

### New names and terms (12.5)

**The import lines.** Everything this step imports is here:

```ts
// src/drain.ts
import type { ServerType } from '@hono/node-server';
// test/drain.test.ts
import { createServer as createHttp2Server } from 'node:http2';
import http from 'node:http';
// test/shutdown.test.ts
import http from 'node:http';
import net from 'node:net';
```

| Name | From | What it is | What we use it for |
|---|---|---|---|
| `ServerType` | `@hono/node-server` | A type: `Server \| Http2Server \| Http2SecureServer`. It is what `serve()` returns, because the library can serve HTTP/1.1, HTTP/2 and HTTP/2 over TLS. | The type of the server that `closeConnections` receives. Because it is a union, the two connection-closing methods cannot be called without looking for them first. |
| `server.close(callback)` | `node:http` | Stops the server from accepting new connections. On Node 24 it also closes the connections that are idle at that moment. The callback runs when every connection has ended. A call already running is not touched. | Step 2 of How. `http.ts` turns the callback into a promise (`listenerClosed`) that `closeConnections` waits for. |
| `closeIdleConnections()` | `node:http` (`http.Server` only) | Closes the connections that are not in the middle of a request, after any answer being written has been sent. | `closeConnections` calls it every 50 ms, so a connection that goes idle during the drain is closed as soon as it does. |
| `closeAllConnections()` | `node:http` (`http.Server` only) | Closes every connection at once, including ones with an answer in progress. | The last resort of `closeConnections`, after its 1.5 second budget. |
| `http.Agent`, `reusedSocket` | `node:http` | The client side: an `Agent` with `keepAlive: true` keeps its sockets for the next request, and `request.reusedSocket` says whether a request went out on one. | In `shutdown.test.ts`, to send a request on a connection that was already open, and to check that it really was. |
| `net.connect` | `node:net` | Opens a raw TCP connection. | In `shutdown.test.ts`, to ask "is the port still accepting?" and read `ECONNREFUSED`. |
| `createServer` from `node:http2` | `node:http2` | A bare HTTP/2 server object. | In `drain.test.ts`, as a server that has no `closeAllConnections`. |

**Terms and names of our own:**

| Term | What it is | Why it is here |
|---|---|---|
| **Graceful shutdown, drain** | Stopping by finishing the work in hand first. "Draining" is the waiting part. | The point of the step. |
| **`SIGTERM`, `SIGINT`, `SIGKILL`** | Signals a process can get. `SIGTERM` is the polite request to stop (what `docker stop` and an orchestrator send). `SIGINT` is Ctrl+C. `SIGKILL` cannot be caught: the process is ended at once, with no cleanup. | We handle the first two. Docker sends the third if a stop takes too long. |
| **Listener and connection** | The listener is the open port that accepts new connections. A connection is one client that is already talking to the server. | Stopping the listener refuses new clients but does not end the conversations that are under way. That is the difference this step relies on. |
| **Keep-alive, idle connection** | A client may keep a connection open and send its next request on it. While nothing is being sent or answered, it is idle. | An idle connection stays open for up to 5 seconds after its last answer, which would hold a shutdown. `closeConnections` closes them. |
| **In flight** | A request that has arrived and whose answer is not yet fully sent. | What the drain waits for. |
| **Grace period** (`SHUTDOWN_GRACE_MS`) | How long the drain waits before it gives up and cuts what is left. | The limit that stops a drain from hanging. |
| **`Connection: close`, `Retry-After`** | Standard HTTP headers. The first tells the client not to reuse this connection. The second says how many seconds to wait before trying again. | On the `503` that refuses a request after the signal: leave this connection, and try again in a second (that tries another instance behind a proxy). |
| **Exit code** | The number a process ends with: `0` means it finished well, anything else means it did not. | `0` for a stop that cut nothing, `1` for one that did, so an orchestrator or a script can tell. |
| **`stop_grace_period`** | A Compose setting: how long Docker waits after `SIGTERM` before it sends `SIGKILL`. Default 10 s. | Set to 15 s for the servers, to cover the slowest stop (14.5 s). |
| **`createDrain()`** ([drain.ts](../../packages/server/src/drain.ts)) | Returns `{ enter, count, waitIdle }`. `enter()` counts a request and returns a function to call once when its answer is over (calling it again does nothing). `count()` is how many are in flight. `waitIdle(ms)` resolves `true` when none are, or `false` after `ms`. | The counter behind the drain. It is its own object so it can be tested without a server. |
| **`closeConnections(server, closed, budgetMs)`** | Closes idle sockets every 50 ms until `closed` (the promise from `server.close`) resolves or the budget runs out, then cuts what is left. Resolves `true` when nothing had to be cut. | Step 7 of How. |
| **`shutdown(signal)`** ([http.ts](../../packages/server/src/http.ts)) | The sequence in How. Called by the `SIGINT` and `SIGTERM` handlers. | The step itself. |
| **`afterBody()`** | The helper in `http.ts` (since Stage 7) that runs a function when an answer's body has been fully sent or the client has gone. | Reused to end the count at the right moment, not when the answer merely starts. |
| **`delayMs`** ([stub-weather.ts](../../packages/server/test/helpers/stub-weather.ts)) | A test helper field: the weather stand-in holds every good answer back this many milliseconds. | Makes a call slow without any hook in the server. |
| **`signal()` and `exited`** ([http-server.ts](../../packages/server/test/helpers/http-server.ts)) | Test helper fields: send the server process a signal, and a promise of how it ended (exit code and signal). | So a test can send `SIGTERM` and check the exit code. |
| **`docker/drain-test.mjs`** | The Docker test: a slow weather stand-in on the host, a call through the proxy, and a stop of the instance that runs it. | The Docker proof, like the kill test of 11.4. |
| **`OPEN_METEO_URL`** | Where the weather tools fetch from. Already read by `create-server.ts` (the tests use it). The compose file now passes it through, defaulting to the real Open-Meteo. | Lets the Docker test point the servers at the stand-in. |
| **`host.docker.internal`** | A name that Docker Desktop makes resolve, inside a container, to the machine running Docker. | How the containers reach the stand-in on your machine. |

### Test it yourself (12.5)

Use two terminal tabs for steps 5 to 12 (tab 1 runs the server, tab 2 runs `curl`), with a third (tab S) for the stand-in in step 4, on Node 24 (`nvm use 24.22.2`), from the repo root. Steps 13 to 16 use Docker and one tab. I ran the commands of every step. Steps 4 to 12 I ran from a script that wrote the server's output to files where the steps below show it in tab 1, and I did not type them into an interactive tab. Steps 13 to 16 I ran as written. You have not run any of them yet.

1. **Build.** If `packages/web` stops with a Next.js security notice, run the build again: that has been the cause of the earlier "intermittent" failure, and a second run passed each time.
   ```bash
   pnpm build
   ```
2. **Run the new tests.** Expect `19 passed (19)` for the first and `56 passed (56)` for the second (the config and tracing tests together). None needs Redis:
   ```bash
   pnpm exec vitest run packages/server/test/drain.test.ts packages/server/test/shutdown.test.ts
   ```
   ```bash
   pnpm exec vitest run packages/server/test/config.test.ts packages/server/test/tracing.test.ts
   ```
3. **Run the whole suite.** Expect `420 passed | 24 skipped (444)`. With Redis running and `REDIS_URL=redis://localhost:6379` set, expect `444 passed (444)`:
   ```bash
   pnpm test
   ```
4. **Tab S:** start the slow stand-in for the weather API. Every answer is held for 1 second, so a call for 4 places takes about 4 seconds. Expect `slow stand-in on 4797`:
   ```bash
   node -e "require('http').createServer((q,r)=>setTimeout(()=>r.writeHead(200,{'content-type':'application/json'}).end('{\"current\":{\"temperature_2m\":12.3,\"wind_speed_10m\":4.5},\"current_units\":{\"temperature_2m\":\"°C\",\"wind_speed_10m\":\"km/h\"}}'),1000)).listen(4797,'127.0.0.1',()=>console.log('slow stand-in on 4797'))"
   ```
5. **Tab 1:** start the server with the admin port on, pointed at the stand-in. Expect `server running on http://localhost:4785/mcp (stateful)` and `admin endpoints on http://127.0.0.1:4771 (/healthz, /readyz, /metrics)`:
   ```bash
   MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory OPEN_METEO_URL=http://127.0.0.1:4797 pnpm start:http
   ```
6. **Tab 2:** set the headers and the call you will send, then open a session (expect `SID=[<a UUID>]`), then finish the handshake. `CALL` is a `get_weather_batch` for four places, with a progress token:
   ```bash
   H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
   CALL='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_weather_batch","arguments":{"locations":[{"name":"P0","latitude":10,"longitude":20},{"name":"P1","latitude":11,"longitude":21},{"name":"P2","latitude":12,"longitude":22},{"name":"P3","latitude":13,"longitude":23}]},"_meta":{"progressToken":"p1"}}}'
   ```
   ```bash
   SID=$(curl -si -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
   ```
   ```bash
   curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
   ```
7. **Tab 2:** stop the server while the call is running. This one block has to run together, because its timing matters: it starts the call in the background, sends `SIGTERM` to the server one second later, asks the two admin endpoints and the MCP port while it drains, waits for the call, and prints what the call received. Expect: `{"status":"not ready","reason":"shutting down"} [503]`, then `{"status":"ok"} [200]`, then `http 000` (the port refuses), then four `notifications/progress` messages ending in `P3 done`, then a `"result"`:
   ```bash
   (curl -s -N -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "$CALL" > /tmp/mcp-12-5-call.txt &); sleep 1; kill -TERM $(lsof -ti tcp:4785 -sTCP:LISTEN); sleep 0.5
   echo "--- /readyz while draining:"; curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/readyz
   echo "--- /healthz while draining:"; curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/healthz
   echo "--- a new connection to the MCP port:"; curl -s -m 2 -o /dev/null -w 'http %{http_code}\n' http://127.0.0.1:4785/mcp
   sleep 4; echo "--- the call's answer:"; cat /tmp/mcp-12-5-call.txt
   ```
8. **Tab 1:** read what the server printed, and check how it ended. Expect these lines (with `req=…`, `session=…` and `instance=…` tails), in this order, and then the prompt back. `shutdown: all requests finished` is about 3 seconds after the `waiting up to` line. Then run the second command and expect `0`:
   ```
   shutdown: SIGTERM, waiting up to 8000ms for 1 request(s) in flight
   {"type":"audit", ... "tool":"get_weather_batch", ... "outcome":"ok", "ms":4031}
   shutdown: all requests finished after 2982ms
   session <id> closed (0 active)
   shutdown: done after 2984ms
   ```
   ```bash
   echo $?
   ```
9. **A call that outlasts the limit is cut.** In tab 1 start a server that waits only half a second. In tab 2 repeat step 6 (a new server has a new session, so run the `SID` and handshake commands again; `H` and `CALL` are still set), then run the block. Expect, in tab 1, `waiting up to 500ms for 1 request(s) in flight`, `500ms is up, cutting 1 request(s) still running` and `done after 510ms, 1 request(s) cut`; in tab 2, `0` or `1` progress messages (the first comes at about 1 second) and `0` results; and `echo $?` in tab 1 gives `1`:
   ```bash
   SHUTDOWN_GRACE_MS=500 MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory OPEN_METEO_URL=http://127.0.0.1:4797 pnpm start:http
   ```
   ```bash
   (curl -s -N -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "$CALL" > /tmp/mcp-12-5-call.txt &); sleep 1; kill -INT $(lsof -ti tcp:4785 -sTCP:LISTEN); sleep 3; grep -c 'notifications/progress' /tmp/mcp-12-5-call.txt; grep -c '"result"' /tmp/mcp-12-5-call.txt
   ```
10. **A second signal exits at once.** Start the server as in step 5 (or without the admin port), open a new session as in step 6, and run the block. It sends `SIGINT` twice, half a second apart. In tab 1, expect `waiting up to 8000ms for 1 request(s) in flight`, then `SIGINT again, exiting now`, with no `done after` line, and `echo $?` gives `1`. In tab 1 you can also press Ctrl+C twice yourself. Tab 2 gets no `"result"`:
    ```bash
    (curl -s -N -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "$CALL" > /tmp/mcp-12-5-call.txt &); sleep 1; PID=$(lsof -ti tcp:4785 -sTCP:LISTEN); kill -INT $PID; sleep 0.5; kill -INT $PID; sleep 1.5; grep -c '"result"' /tmp/mcp-12-5-call.txt
    ```
11. **An idle server leaves at once.** Start the server as in step 5, make no call, and send it `SIGINT` (or press Ctrl+C in tab 1). Expect `shutdown: SIGINT, no requests in flight` and `shutdown: done after 0ms`, the prompt back in well under a second (I measured 0.48 s from the signal to the end, `pnpm` included, not the 8 s of the grace period), and `echo $?` gives `0`:
    ```bash
    kill -INT $(lsof -ti tcp:4785 -sTCP:LISTEN)
    ```
12. **A bad setting stops the server.** Expect `Invalid configuration:` and `- SHUTDOWN_GRACE_MS: must be a whole number, 0 or more`, and the server does not start. It exits with `1`:
    ```bash
    SHUTDOWN_GRACE_MS=soon MCP_SERVER_PORT=4785 pnpm start:http
    ```
    Then stop the stand-in in tab S with Ctrl+C.
13. **Docker: start the stack with the servers pointed at the stand-in.** Docker must be running and the build from step 1 must be current. The stand-in itself is started by the test in the next step, so tab S must be stopped first (it uses the same port, 4797). Expect `Healthy` for redis, issuer, server-a, server-b and proxy:
    ```bash
    OPEN_METEO_URL=http://host.docker.internal:4797 docker compose -f docker/compose.scale.yml up -d --wait
    ```
14. **Docker: run the drain test.** It starts the stand-in, makes a 4-second call through the proxy, stops the instance that runs it, and checks eight things. Expect eight `PASS` lines and `DRAIN TEST PASSED` (the output is shown under Example, from a real run). If it says the servers are not pointed at the stand-in, step 13 was run without the variable:
    ```bash
    node docker/drain-test.mjs
    ```
15. **Docker: the kill test still passes.** Bring the stack back to its normal settings (the real Open-Meteo), then run it. Expect six `PASS` lines and `KILL TEST PASSED`. You may also see a line saying a server already holds a live copy and is being restarted; that is normal:
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
    ```bash
    node docker/kill-test.mjs
    ```
16. **Docker: clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```

## 12.6 The proxy finds the servers by name on every request

### What

A fix, not a new signal. It comes from 12.4: with Jaeger stopped, the kill test failed (`502` or `504`) in 5 of 5 runs, and the cause was the proxy. nginx looked up `server-a` and `server-b` once, when it started, and kept those addresses. A server that restarted with a different address could not be reached through the proxy any more.

This step brings no new package and changes no server code. It changes three files in `docker/`:

- **[`proxy.conf`](../../docker/proxy.conf)** finds the servers by name on every request, not once at startup. The `upstream` block and its `max_fails` setting are gone.
- **[`compose.scale.yml`](../../docker/compose.scale.yml)** gives both servers one shared network alias, `mcp-servers`, so one lookup returns both addresses.
- **[`kill-test.mjs`](../../docker/kill-test.mjs)** no longer waits 6 seconds after it restarts the owner. That wait only hid a second problem (nginx skipping a server for 5 seconds after one failure, from 11.4), which went away together with the `upstream` block.

There is no new test in `pnpm test`, because the check needs Docker. The new names (`resolver`, `valid=`, a variable in `proxy_pass`, a network alias and others) are explained, with what each is for, under [New names and terms (12.6)](#new-names-and-terms-126).

### How the stack fits together

This is the stack that [`compose.scale.yml`](../../docker/compose.scale.yml) starts and [`proxy.conf`](../../docker/proxy.conf) fronts. Compose creates the boxes and the network between them; `proxy.conf` is only the rules inside the nginx box.

```mermaid
flowchart LR
    C["Client<br/>localhost:4790"] -->|"published 4790:80"| P

    subgraph N["Docker network, started by compose.scale.yml"]
        P["nginx proxy<br/>round-robin"]
        A["server-a<br/>MCP port 4768"]
        B["server-b<br/>MCP port 4768"]
        R[("Redis<br/>sessions")]
        P --> A
        P --> B
        A --> R
        B --> R
    end
```

What each part is for:

1. **Client to proxy.** Clients call one address, `localhost:4790`. Compose publishes the proxy's port 80 there, so the client never learns that there are two servers.
2. **Proxy to a server.** nginx sends each new request to `server-a` or `server-b` in turn (round-robin). If the chosen one refuses, or says nothing for 2 seconds, it retries on the other (`proxy_next_upstream` with `proxy_connect_timeout 2s`).
3. **Servers to Redis.** Both servers keep their sessions in Redis, so a session created on one is readable from the other. Without it, the retry in step 2 would land on a server that has never heard of the session.
4. **Failover.** If `server-a` stops, the next request goes to `server-b`, which finds the session in Redis and answers. The client sees no break. `docker/kill-test.mjs` checks exactly this.

Two parts are left out of the drawing to keep it readable. The **issuer** runs beside Redis and publishes the public key, so either server can check a token without sharing anything with the other. Each server's **admin port** (`127.0.0.1:4771`, for `/readyz` and `/metrics`) is only reachable from inside its own container; Compose uses `/readyz` to start the proxy only after both servers are healthy.

### Why

Docker gives a container an address when it starts, taken from the free ones on the network. A container that restarts can get a different one. In the 12.4 runs, stopping Jaeger freed its address, and a server that restarted took it.

Here is a run on the new config. The addresses of the two servers changed while the kill test ran:

| | `server-a` | `server-b` |
|---|---|---|
| After `up` | `172.22.0.6` | `172.22.0.5` |
| After three kill tests | `172.22.0.5` | `172.22.0.4` |

A proxy that remembered the first row would send to `.6`, where no container is any more, and to `.5`, which is now the other server. Every request that landed on `.6` waited for the connect timeout. That is what the 12.4 failure looked like (I compared the addresses then). The new config reads the addresses again instead of remembering them.

### How

| Piece | Before (11.4) | After (12.6) | Why |
|---|---|---|---|
| Where the servers are named | `upstream mcp_servers { server server-a:4768 ...; server server-b:4768 ...; }` | `set $mcp_servers http://mcp-servers:4768;` and `proxy_pass $mcp_servers;` | nginx looks up a name that is written in `proxy_pass` **as a variable** each time a request needs it. A name in an `upstream` block is looked up once, at startup. Open-source nginx cannot re-look it up (only the paid nginx Plus can), so the name moved out of the block. |
| Who answers the lookup | not set | `resolver 127.0.0.11 valid=2s ipv6=off;` | A name in a variable needs a DNS server to ask, and nginx has none unless told. `127.0.0.11` is Docker's own. |
| One name for both servers | none (two names) | `networks: default: aliases: [mcp-servers]` on both servers | One name that both servers answer to, so a single lookup returns both addresses and nginx still alternates between them. |
| Skipping a failed server | `max_fails=1 fail_timeout=5s` | none | These belong to the `upstream` block. A stopped server drops out of the lookup instead, and a request that still reaches its old address is retried on the other one (`proxy_next_upstream`, unchanged). |
| Kill test | waits 6 s after the restart | no wait | The wait only existed to hide the 5-second skip above. |

What happens to one request now:

1. The request reaches nginx.
2. nginx needs the addresses of `mcp-servers`. If it has an answer less than 2 seconds old it uses that one, otherwise it asks Docker's DNS (`127.0.0.11`).
3. Docker's DNS answers with the address of **every running container that has the alias**: `server-a` and `server-b`.
4. nginx picks one. If it refuses, or does not answer within 2 seconds (`proxy_connect_timeout`), nginx tries the other (`proxy_next_upstream error timeout`).

### Example, from a real run

On the unchanged config, with Jaeger stopped, the kill test failed on the call after the owner was stopped:

```
stopping server-a ...
FAIL  same session id still works after server-a died  (HTTP 504)
FAIL  the home location survived
FAIL  server-b rebuilt the session from Redis after server-a died
FAIL  a made-up session id is still 404  (HTTP 504)
```

After the change, the lookup from inside the proxy returned both servers (the same addresses as the first row of the table above):

```
Name:	mcp-servers
Address: 172.22.0.5
Name:	mcp-servers
Address: 172.22.0.6
```

And the kill test, with Jaeger stopped and the servers' addresses changing under it, passed:

```
stopping server-a ...
PASS  same session id still works after server-a died  (HTTP 200)
PASS  the home location survived  (Dubai: 27.5°C, wind 11.2 km/h)
PASS  server-b rebuilt the session from Redis after server-a died
PASS  a made-up session id is still 404  (HTTP 404)
starting server-a again ...

KILL TEST PASSED
```

### Proof

- **The failure was reproduced first,** on the unchanged config in this session: Jaeger up and then stopped, then the kill test. It failed with `HTTP 504`, as in the output above.
- **`nginx -t` accepts the new file,** and a lookup of `mcp-servers` from inside the proxy container returned both servers.
- **The kill test passed 16 of 16 runs after the change:** 12 with Jaeger stopped (the case that failed 5 of 5 before) and 4 on the plain stack. 12 of the 16 ran without the 6-second wait, back to back. In the 11.4 runs, 1 of 6 without the wait got a `502`, so 12 clean runs is evidence and not proof.
- **The addresses did change** during the runs (the table under Why), so the runs did meet the case the old config could not handle.
- **Both servers still get traffic.** 20 new sessions split 8 and 12, 10 split 8 and 2, and 60 split 32 and 28 (counted from each server's `session ... opened` lines).
- **The 12.5 drain test still passes** on the new proxy config: eight `PASS` lines, including a new request answered by the other server while one drains.
- **Not in `pnpm test`.** The check needs Docker. I ran the commands under "Test it yourself" in order, on a fresh stack, and each gave the output described.

### Known limits

- **The split is random, not strict alternation.** The old `upstream` block gave 5 and 5 in turn. Now the 10-request run was 8 and 2. Over 60 it was 32 and 28. I think nginx picks among the addresses at random, but I did not read its code or check. Any instance can answer (that is Stage 11's point), so this only affects how even the load is.
- **Up to 2 seconds of old answer.** nginx keeps an answer for `valid=2s`. In that time a request can still go to an address that has changed. If nothing is there it is refused and retried on the other server. If a different container took the address, the request may reach that one, which is not an MCP server. I did not try to hit this window on purpose.
- **I did not see which mechanism did the work.** A stopped server should leave Docker's answer, and a request that still reaches it is retried. I did not look up the name while a server was stopped, so I cannot say which of the two carried each run.
- **No memory of failures any more.** `max_fails` is gone. A server that is up in DNS but not answering (a hung process, not a stopped container) is tried on every request, and each try costs up to the 2-second connect timeout before the retry. This is from the config, not from a test.
- **Docker's DNS only.** `127.0.0.11` exists inside containers on a Compose network. Another platform has a different DNS address, so `resolver` would need to change there. I ran this on Docker 24.0.6 (Docker Desktop) only.
- **A third server needs the alias too.** The two servers get it from the shared `x-server` block, so a copy that uses the same block gets it automatically.
- **Editing `proxy.conf` needs a proxy restart.** nginx reads the file when it starts. `docker compose -f docker/compose.scale.yml restart proxy` re-reads it. I recreated the whole stack each time and did not try the restart on its own.
- **One proxy, no TLS.** Unchanged from 11.4. That is Stage 13.

### New packages (12.6)

None.

### New names and terms (12.6)

| Name | What it is | What it is for here |
|---|---|---|
| DNS | The system that turns a name such as `mcp-servers` into an IP address. | How nginx finds the servers. |
| `resolver 127.0.0.11 valid=2s ipv6=off;` | An nginx setting that names the DNS server nginx should ask when it has to look up a name while running. | A name in a variable is looked up at request time, and nginx has no DNS server unless told. |
| `127.0.0.11` | The address of the DNS server that Docker runs inside every container on a Compose network. | It knows the service names and aliases of the containers on that network. |
| `valid=2s` | How long nginx keeps a DNS answer. It overrides the lifetime Docker puts on the answer. | A restarted server is found again within 2 seconds. |
| `ipv6=off` | Tells nginx not to ask for IPv6 addresses (AAAA records). | The Compose network here has no IPv6 addresses to find, so the second lookup would only add work. |
| `set $mcp_servers http://mcp-servers:4768;` | `set` stores a value in an nginx variable. Names of variables start with `$`. | Holds the address of the servers, so `proxy_pass` can use it. |
| `proxy_pass $mcp_servers;` | `proxy_pass` forwards a request to the address it is given. With a variable, nginx works out the target when the request arrives. With a literal name it does so once, at startup. | The whole fix. With no path after the variable, the request path goes to the server unchanged. |
| Network alias (`networks: default: aliases: [mcp-servers]`) | An extra DNS name for a container on a network. If several containers have the same alias, a lookup returns all their addresses. `default` is the network Compose creates. | One name for both servers, so one lookup returns both. |
| `nslookup` | A command that asks a DNS server for the addresses of a name. It is in the `nginx:alpine` image. | The test steps use it to show what the proxy's DNS returns. |

### Test it yourself (12.6)

Docker must be running, and the build must be current, because the servers run the compiled code (run `pnpm build` if you have not built since your last change). Use one terminal tab, on Node 24 (`nvm use 24.22.2`), from the repo root. No server code changed, so there are no new unit tests. I ran the commands of every step, in this order, on a fresh stack.

1. **Docker: start the stack with the Jaeger overlay.** Expect `Healthy` for every container (redis, issuer, both servers, jaeger and proxy):
   ```bash
   docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml up -d --wait
   ```
2. **Check that nginx accepts the new file.** Expect `syntax is ok` and `test is successful`:
   ```bash
   docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml exec proxy nginx -t
   ```
3. **Ask the proxy's DNS for the shared name, and list the servers' real addresses.** Expect two `Address:` lines under `Name: mcp-servers`, and the same two addresses as the servers have below them (the numbers differ on your machine, and the two servers may come in either order):
   ```bash
   docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml exec proxy nslookup mcp-servers 127.0.0.11
   ```
   ```bash
   docker inspect -f '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' docker-server-a-1 docker-server-b-1
   ```
4. **Both servers still get traffic.** Make a token, open 20 sessions through the proxy, then count how many each server opened. Expect the two numbers to add up to 20, with both above zero. They will not be equal (mine were 8 and 12):
   ```bash
   T=$(docker compose -f docker/compose.scale.yml exec -T issuer node packages/server/build/auth/issuer-cli.js token --sub alice --scope "mcp:tools weather:use" | tr -d '\r\n')
   ```
   ```bash
   for i in $(seq 1 20); do curl -s -o /dev/null -X POST http://localhost:4790/mcp -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"spread","version":"0"}}}'; sleep 0.15; done
   ```
   ```bash
   docker compose -f docker/compose.scale.yml logs --no-log-prefix server-a | grep -c ' opened'
   ```
   ```bash
   docker compose -f docker/compose.scale.yml logs --no-log-prefix server-b | grep -c ' opened'
   ```
5. **Stop Jaeger.** This is the step that broke the kill test before 12.6, because the free address was taken by a restarted server:
   ```bash
   docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml stop jaeger
   ```
6. **Run the kill test three times in a row.** Expect six `PASS` lines and `KILL TEST PASSED` each time. A line saying a server already holds a live copy and is being restarted is normal. There is no wait between runs any more:
   ```bash
   for i in 1 2 3; do node docker/kill-test.mjs; done
   ```
7. **The addresses changed, and it still worked.** Run the list from step 3 again. Expect at least one address to differ from step 3. (In my run, `server-a` went from `.6` to `.5` and `server-b` from `.5` to `.4`.) This is the case the old config could not handle:
   ```bash
   docker inspect -f '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' docker-server-a-1 docker-server-b-1
   ```
8. **The plain stack, with no overlay.** Remove the stack, start it again with only the scale file, and run the kill test. Expect `KILL TEST PASSED`:
   ```bash
   docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml down -v
   ```
   ```bash
   docker compose -f docker/compose.scale.yml up -d --wait
   ```
   ```bash
   node docker/kill-test.mjs
   ```
9. **Docker: clean up.** `-v` also removes the issuer key:
   ```bash
   docker compose -f docker/compose.scale.yml down -v
   ```

## Try it end to end

Steps 12.1 to 12.6 exist, so this is the whole of Stage 12, in the order it was built. Parts 1 to 6 are 12.1, Parts 7 to 9 are 12.2, Parts 10 to 12 are 12.3, Parts 13 to 15 are 12.4, Parts 16 to 18 are 12.5 and Part 19 is 12.6. Each step's own "Test it yourself" section has the same commands, with the reasoning around them.

Use **two terminal tabs**, or three where a part says so. Tab 1 runs the server, on Node 24 (`nvm use 24.22.2`). Tab 2 sends requests with `curl`. Run every command from the repo root. Each part says which tab to use, what to type and what you should see, and names the matching steps in [Test it yourself (12.1)](#test-it-yourself-121) or [Test it yourself (12.2)](#test-it-yourself-122).

Parts 1 to 9 are 12.1 and 12.2: I ran them, and you ran them too and they work. Parts 10 to 12 are 12.3, Parts 13 to 15 are 12.4, Parts 16 to 18 are 12.5 and Part 19 is 12.6: I ran them, and you have not yet.

### Part 1: build and run the tests (12.1 steps 1 to 4)

1. **Tab 1:** build.
   ```bash
   pnpm build
   ```
   If `packages/web` fails and the server and client built, run it again. That failure is intermittent and its cause is not found.
2. **Tab 1:** run the suite. Expect `Tests  327 passed | 21 skipped (348)`. The skipped tests need Redis, and 12.1 step 3 runs them with Redis.
   ```bash
   pnpm test
   ```

### Part 2: the JSON format, and following one session (12.1 steps 5 to 7)

3. **Tab 1:** start the server with JSON logs and debug level. The `2>` at the end sends the server's log lines to the file `/tmp/mcp-12-1.log`, so tab 1 stays quiet. That is expected. The server writes to stderr and has no log-file setting; the file comes only from this redirect, and each run overwrites it.
   ```bash
   MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory LOG_FORMAT=json LOG_LEVEL=debug INSTANCE_ID=laptop pnpm start:http 2> /tmp/mcp-12-1.log
   ```
4. **Tab 2:** set the request headers once. Tab 2 keeps them for the later parts.
   ```bash
   H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
   ```
5. **Tab 2:** open a session. Expect `SID=[<a UUID>]`. Do not go on until it prints one. With an empty `SID`, the next requests get `400`, and `grep` in step 8 prints the whole file.
   ```bash
   SID=$(curl -si -X POST localhost:4785/mcp "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
   ```
   If it prints `SID=[]`, run the same request without the pipe to see the raw response:
   ```bash
   curl -si -X POST localhost:4785/mcp "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
   ```
6. **Tab 2:** send the handshake. It prints nothing.
   ```bash
   curl -s -o /dev/null -X POST localhost:4785/mcp "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
   ```
7. **Tab 2:** call `add`. Expect an event containing `"text":"5"`.
   ```bash
   curl -s -X POST localhost:4785/mcp "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add","arguments":{"a":2,"b":3}}}'
   ```
8. **Tab 2:** search the log for that one session.
   ```bash
   grep "$SID" /tmp/mcp-12-1.log
   ```
   Expect six JSON lines, each with `session` set to your id and `instance` set to `laptop`:
   - `session … opened (1 active)` and `POST /mcp 200`, the `initialize` call, with one `req`.
   - `POST /mcp 202`, the handshake, with its own `req`.
   - `add called with a=2, b=3`, at level `debug`.
   - The audit line, with `"type":"audit"` and `"tool":"add"`.
   - `POST /mcp 200`, the `add` call.

   The last three lines share one `req`. That is how one call is tied together. To watch lines arrive live, run `tail -f /tmp/mcp-12-1.log` in a third tab.
9. **Tab 1:** press Ctrl+C to stop the server.

### Part 3: the default text format (12.1 step 8)

10. **Tab 1:** start the server with no `LOG_FORMAT`, `LOG_LEVEL` or `2>`, so the lines print in the terminal.
    ```bash
    MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
    ```
11. **Tab 2:** repeat steps 5, 6 and 7. Do not repeat step 4, because `H` is still set. Run step 5 again, because the restarted server needs a new session.
12. **Tab 1:** read the lines. Expect the text before `req=` to match what the server printed before 12.1, and a `key=value` tail added. `instance` is your machine's hostname, because `INSTANCE_ID` is not set:
    ```
    [mcp-demo] session 548b73ac-… opened (1 active) req=fff1719d session=548b73ac-… instance=<hostname>
    [mcp-demo] POST /mcp 200 14ms req=fff1719d session=548b73ac-… instance=<hostname>
    [mcp-demo] POST /mcp 202 2ms req=157cd27a session=548b73ac-… instance=<hostname>
    {"type":"audit",…,"tool":"add","outcome":"ok",…}
    [mcp-demo] POST /mcp 200 3ms req=58100fc1 session=548b73ac-… instance=<hostname>
    ```
    There is **no** `add called with` line, because it is a `debug` line and the default level is `info`. Two lines look different: the startup line has no `[mcp-demo]` prefix, and the audit line is always JSON.
13. **Tab 1:** press Ctrl+C. Expect `session … closed (0 active)`, with `session=` but no `req=`, because no request is running at shutdown.

### Part 4: the debug level (12.1 step 9)

14. **Tab 1:** start the server at debug level.
    ```bash
    LOG_LEVEL=debug MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
    ```
15. **Tab 2:** repeat steps 5, 6 and 7 (a new session again).
16. **Tab 1:** expect one extra line, before the audit line, with the same `req` as the audit line and the final `POST /mcp 200`:
    ```
    [mcp-demo] add called with a=2, b=3 req=fd38482e session=0a049ae1-… instance=<hostname>
    ```
    Tool arguments such as latitudes, operands and file paths can be sensitive, so they print only when you ask for `debug` (decision D2).
17. **Tab 1:** press Ctrl+C.

### Part 5: a bad setting stops the server (12.1 step 10)

18. **Tab 1:** start the server with an invalid level.
    ```bash
    LOG_LEVEL=loud MCP_SERVER_PORT=4785 pnpm start:http
    ```
    Expect `Invalid configuration:` and then `- LOG_LEVEL: must be debug, info, warn or error`. The server does not stay up.
19. **Tab 1:** check the exit code. Expect `1`.
    ```bash
    echo $?
    ```

### Part 6: the Docker stack still works (12.1 step 11)

Several things outside the server's own tests read log text, and the kill test is the main one. This part shows that 12.1 did not break the messages it looks for. Docker must be running.

20. **Tab 1:** build. Skip this if you built in step 1 and changed nothing since.
    ```bash
    pnpm build
    ```
21. **Tab 1:** start the five containers (Redis, issuer, two servers and the proxy) and wait until they are healthy.
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
22. **Tab 1:** run the kill test. Expect six `PASS` lines and `KILL TEST PASSED`.
    ```bash
    node docker/kill-test.mjs
    ```
23. **Tab 1:** remove everything, including the issuer key volume.
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```

In Docker, `instance=` is `server-a` or `server-b`, because 12.2 sets `INSTANCE_ID` per server in the compose file. Before 12.2 it was the container id.

### Part 7: the admin listener (12.2 steps 5 to 12)

This part needs the build from step 1. Use tab 1 for the server and tab 2 for `curl`.

24. **Tab 1:** start a server with the admin listener on. The two lines to look for are the usual `server running on` line and `admin endpoints on http://127.0.0.1:4771 (/healthz, /readyz)`.
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
    ```
25. **Tab 2:** ask the two questions. Expect `{"status":"ok"} [200]` and `{"status":"ready"} [200]`. `/healthz` means "the process answers", and `/readyz` means "send me traffic".
    ```bash
    curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/healthz
    ```
    ```bash
    curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/readyz
    ```
26. **Tab 2:** ask the MCP port the same questions. Expect `404` for both. The probes belong on the admin port only:
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4785/healthz
    ```
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4785/readyz
    ```
27. **Tab 2:** see where the admin port is bound. Expect `127.0.0.1:4771`, not `*:4771`, so only this machine can reach it:
    ```bash
    lsof -nP -iTCP:4771 -sTCP:LISTEN
    ```
    In tab 1 you now see two `GET … 404` lines for the MCP port, and no line for the admin probes. The admin port is a separate app with no request log.
28. **Tab 1:** press Ctrl+C, then start the server without `ADMIN_PORT`. Expect no `admin endpoints` line:
    ```bash
    MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
    ```
29. **Tab 2:** confirm nothing listens on the admin port. Expect `000`:
    ```bash
    curl -s -m 2 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4771/readyz
    ```
30. **Tab 1:** press Ctrl+C, then try the same port for both. Expect `Invalid configuration:` and `- ADMIN_PORT: must differ from the MCP port (the admin listener is a separate port)`, and then exit code `1`:
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4785 pnpm start:http
    ```
    ```bash
    echo $?
    ```
31. **Tab 2:** make the admin port busy, and leave it running:
    ```bash
    node -e "require('net').createServer().listen(4771,'127.0.0.1')"
    ```
    **Tab 1:** start the server on that port. Expect `Cannot start the admin listener on 127.0.0.1:4771 (EADDRINUSE). Check ADMIN_PORT and ADMIN_HOST.` and exit code `1`. The `server running on` line may print first.
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
    ```
    Press Ctrl+C in tab 2 to free the port.

### Part 8: Redis goes away and comes back (12.2 step 13)

This shows readiness changing while the process stays healthy. It uses a separate Redis on port 6390, so yours on 6379 is not touched. You need three tabs.

32. **Any tab:** start the separate Redis:
    ```bash
    docker run -d --name mcp-readyz-redis -p 6390:6379 redis:7
    ```
33. **Tab 1:** start the server on it, with the admin listener:
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=redis REDIS_URL=redis://localhost:6390 pnpm start:http
    ```
34. **Tab 2:** probe every 1.5 seconds, and leave it running. Expect `{"status":"ready"}` for now:
    ```bash
    while true; do date +%T; curl -s http://127.0.0.1:4771/readyz; echo; sleep 1.5; done
    ```
35. **Tab 3:** stop Redis. Within about 3 seconds tab 2 changes to `{"status":"not ready","reason":"session store unavailable"}`. The server does not crash, and `/healthz` stays `200`:
    ```bash
    docker stop mcp-readyz-redis
    ```
    ```bash
    curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/healthz
    ```
36. **Tab 3:** start Redis again. Within about 4 to 8 seconds tab 2 goes back to `{"status":"ready"}`:
    ```bash
    docker start mcp-readyz-redis
    ```
    Tab 1 has one `readiness: not ready (session store unavailable)` line and one `readiness: ready again` line, however many probes ran. Press Ctrl+C in tabs 1 and 2, then clean up:
    ```bash
    docker rm -f mcp-readyz-redis
    ```

### Part 9: the Docker stack, healthy and unhealthy (12.2 steps 14 to 20)

Docker must be running, and the build from step 1 must be current. Use one tab.

37. **Start the stack and wait for health.** Expect `Healthy` for redis, issuer, server-a, server-b and proxy, in about 7 seconds. The proxy starts only after both servers are healthy:
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
38. **List the containers.** Expect `(healthy)` for server-a and server-b:
    ```bash
    docker compose -f docker/compose.scale.yml ps
    ```
39. **Check the admin port is private.** From inside a server it answers. From your Mac it does not (stop your own server on 4771 first, if you have one). Expect `{"status":"ready"}` and then `http 000`:
    ```bash
    docker compose -f docker/compose.scale.yml exec -T server-a wget -qO- http://127.0.0.1:4771/readyz
    ```
    ```bash
    curl -s -m 2 -o /dev/null -w 'http %{http_code}\n' http://127.0.0.1:4771/readyz
    ```
40. **Read the logs.** Expect `instance=server-a` and `instance=server-b`, and an `admin endpoints on` line for each:
    ```bash
    docker compose -f docker/compose.scale.yml logs --no-log-prefix server-a server-b
    ```
41. **Run the kill test.** Expect six `PASS` lines and `KILL TEST PASSED`:
    ```bash
    node docker/kill-test.mjs
    ```
42. **Take Redis away.** After about 8 seconds, expect both servers `(unhealthy)`:
    ```bash
    docker compose -f docker/compose.scale.yml stop redis
    ```
    ```bash
    docker compose -f docker/compose.scale.yml ps
    ```
43. **Look at the answers inside a server.** `wget` only says `HTTP/1.1 503`, so use `node` for the body. Expect `503 {"status":"not ready","reason":"session store unavailable"}`, and then `{"status":"ok"}` from `/healthz`:
    ```bash
    docker compose -f docker/compose.scale.yml exec -T server-a node -e "fetch('http://127.0.0.1:4771/readyz').then(async r => console.log(r.status, await r.text()))"
    ```
    ```bash
    docker compose -f docker/compose.scale.yml exec -T server-a wget -qO- http://127.0.0.1:4771/healthz
    ```
44. **Bring Redis back.** After about 5 seconds, expect both servers `(healthy)` again, and one `not ready` and one `ready again` line per server:
    ```bash
    docker compose -f docker/compose.scale.yml start redis
    ```
    ```bash
    docker compose -f docker/compose.scale.yml ps
    ```
    ```bash
    docker compose -f docker/compose.scale.yml logs --no-log-prefix server-a server-b | grep "readiness:"
    ```
45. **Clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```

### Part 10: build and run the new tests (12.3 steps 1 and 2)

46. **Any tab:** build. If `packages/web` stops with a Next.js security notice, run it again. That has been the cause of the earlier "intermittent" failure, and a second run passed each time:
    ```bash
    pnpm build
    ```
47. **Any tab:** run the 12.3 tests. Expect `22 passed | 2 skipped (24)`. With Redis running and `REDIS_URL=redis://localhost:6379` set, expect `24 passed (24)`:
    ```bash
    pnpm exec vitest run packages/server/test/metrics.test.ts
    ```

### Part 11: counting on a local server (12.3 steps 3 to 7)

This part needs the build from step 46. Use tab 1 for the server and tab 2 for `curl`. Auth is off here, so no token is needed.

48. **Tab 1:** start a server with the admin port on. Expect `admin endpoints on http://127.0.0.1:4771 (/healthz, /readyz, /metrics)`:
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http
    ```
49. **Tab 2:** open a session and make four calls. The last tool name does not exist:
    ```bash
    H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
    ```
    ```bash
    SID=$(curl -si -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
    ```
    ```bash
    curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    ```
    ```bash
    for body in '{"name":"add","arguments":{"a":2,"b":3}}' '{"name":"add","arguments":{"a":1,"b":1}}' '{"name":"divide","arguments":{"a":1,"b":0}}' '{"name":"made_up_tool_1","arguments":{}}'; do curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":$body}"; done
    ```
50. **Tab 2:** read the counts, leaving out everything that is 0. Expect `add` ok 2, `divide` error 1, `other` error 1, six `POST` requests with `2xx`, and `mcp_sessions_active 1`:
    ```bash
    curl -s 'http://127.0.0.1:4771/metrics' | grep -E '^mcp_(tool_calls_total|http_requests_total|sessions_active)' | grep -v ' 0$'
    ```
51. **Tab 2:** send 50 more made-up tool names. The names all land in one `other` series, so expect `other` error 51 and a count of `0` for `made_up` in the whole output:
    ```bash
    for i in $(seq 1 50); do curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"made_up_tool_$i\",\"arguments\":{}}}"; done
    ```
    ```bash
    curl -s 'http://127.0.0.1:4771/metrics' | grep -E 'tool="other"'; curl -s 'http://127.0.0.1:4771/metrics' | grep -c made_up
    ```
52. **Tab 2:** check that `/metrics` is not on the MCP port. Expect `404`, and then `404` for `/mcp` on the admin port. Then press Ctrl+C in tab 1:
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:4785/metrics'
    ```
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:4771/mcp'
    ```

### Part 12: the Docker stack (12.3 steps 8 to 13)

Docker must be running, and the build from step 46 must be current. Use one tab. If you have your own server on port 4771, stop it first.

53. **Start the stack.** Expect `Healthy` for redis, issuer, server-a, server-b and proxy:
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
54. **Make calls through the proxy.** Auth is on in this stack, so get a token first. Expect a number near 600, then a UUID, then `200` five times (four `add` calls and the `divide`) and `403` for the made-up name:
    ```bash
    TOKEN=$(docker compose -f docker/compose.scale.yml exec -T issuer node packages/server/build/auth/issuer-cli.js token --sub alice --scope "mcp:tools weather:use"); echo ${#TOKEN}
    ```
    ```bash
    H=(-H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
    ```
    ```bash
    SID=$(curl -si -X POST 'http://localhost:4790/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
    ```
    ```bash
    curl -s -o /dev/null -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    ```
    ```bash
    for body in '{"name":"add","arguments":{"a":2,"b":3}}' '{"name":"add","arguments":{"a":1,"b":1}}' '{"name":"add","arguments":{"a":4,"b":4}}' '{"name":"add","arguments":{"a":5,"b":5}}' '{"name":"divide","arguments":{"a":1,"b":0}}' '{"name":"made_up_tool_1","arguments":{}}'; do curl -s -o /dev/null -w '%{http_code}\n' -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":$body}"; done
    ```
55. **Read the counts inside each server.** The admin port is not published, so ask from inside. nginx may send everything to one server, so look at both. Added together, expect `add` ok 4, `divide` error 1, a `forbidden` refusal of 1, and `POST` `2xx` 7 (`initialize`, `initialized` and five tool calls). `mcp_sessions_active 1` is on the server that holds the session:
    ```bash
    for s in server-a server-b; do echo "== $s"; docker compose -f docker/compose.scale.yml exec -T $s wget -qO- 'http://127.0.0.1:4771/metrics' | grep -E '^mcp_(tool_calls_total|http_requests_total|sessions_active|refusals_total)' | grep -v ' 0$'; done
    ```
56. **`/metrics` is private.** From the Mac, port 4771 is not published, so expect `000`. Through the proxy, `/metrics` is not an MCP path, so expect `404`:
    ```bash
    curl -s -m 2 -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:4771/metrics'
    ```
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' 'http://localhost:4790/metrics'
    ```
57. **A failover is counted.** Run the kill test. Expect six `PASS` lines and `KILL TEST PASSED`. Then read the counts again. The instance that survived shows `mcp_session_rebuilds_total 1` and a `get_home_weather` call. The instance the test stopped and restarted shows nothing, because its counters started again at 0:
    ```bash
    node docker/kill-test.mjs
    ```
    ```bash
    for s in server-a server-b; do echo "== $s"; docker compose -f docker/compose.scale.yml exec -T $s wget -qO- 'http://127.0.0.1:4771/metrics' | grep -E '^mcp_(session_rebuilds_total|tool_calls_total|sessions_active)' | grep -v ' 0$'; done
    ```
58. **Clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```


### Part 13: build and run the new tests (12.4 steps 1 and 2)

59. **Build.** If `packages/web` stops with a Next.js security notice, run the build again: that has been the cause of the earlier "intermittent" failure, and a second run passed each time.
    ```bash
    pnpm build
    ```
60. **Run the new tests.** The tracing file needs no Redis. Expect `32 passed (32)`. Then the log and config tests: expect `47 passed | 1 skipped (48)`, or `48 passed (48)` with Redis running and `REDIS_URL=redis://localhost:6379` set:
    ```bash
    pnpm exec vitest run packages/server/test/tracing.test.ts
    ```
    ```bash
    pnpm exec vitest run packages/server/test/log.test.ts packages/server/test/config.test.ts
    ```

### Part 14: tracing on a local server, with a tiny collector (12.4 steps 3 to 10)

This part needs the build from step 59. Use three tabs: **R** runs the collector, **1** runs the server, **2** runs `curl`. Auth is off here, so no token is needed.

61. **Tab R:** start a tiny collector that prints every span it receives. It stands in for Jaeger, so no Docker is needed for this part. Expect `collector listening on 4319`:
    ```bash
    node -e "require('http').createServer((q,r)=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>{for(const rs of JSON.parse(b).resourceSpans)for(const sc of rs.scopeSpans)for(const s of sc.spans)console.log(s.name.padEnd(18),'trace',s.traceId,'parent',s.parentSpanId||'-');r.end('{}')})}).listen(4319,'127.0.0.1',()=>console.log('collector listening on 4319'))"
    ```
62. **Tab 1:** start the server with tracing on, and keep a copy of its output. Expect `tracing on, sending spans to http://127.0.0.1:4319 as service mcp-explorer-server instance=<your host name>`, then `server running on http://localhost:4785/mcp (stateful)`:
    ```bash
    MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4319 OTEL_BSP_SCHEDULE_DELAY=200 pnpm start:http 2>&1 | tee /tmp/mcp-12-4.log
    ```
63. **Tab 2:** open a session. Auth is off here, so no token is needed. Set the headers, then get a session id (expect a UUID), then finish the handshake:
    ```bash
    H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
    ```
    ```bash
    SID=$(curl -si -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
    ```
    ```bash
    curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    ```
64. **Tab 2:** make two calls. The first is `add` with a trace context in `params._meta`, the way an MCP client that traces its own work would send it. Expect `"text":"5"`. The second is `divide` by zero, a tool error, with no trace context:
    ```bash
    curl -s -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add","arguments":{"a":2,"b":3},"_meta":{"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}}}'
    ```
    ```bash
    curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"divide","arguments":{"a":1,"b":0}}}'
    ```
65. **Tab R:** read what the collector printed. Expect six lines (their order may differ): a `POST /mcp` for each request, and the two tool spans. The `tools/call add` line has trace `4bf92f3577b34da6a3ce929d0e0e4736`, the one you sent, and parent `00f067aa0ba902b7`. The `tools/call divide` line has a parent, which is its request's `POST /mcp` span, and it shares its trace id with that `POST /mcp` line:
    ```
    POST /mcp            trace <id> parent -
    tools/call add       trace 4bf92f3577b34da6a3ce929d0e0e4736 parent 00f067aa0ba902b7
    POST /mcp            trace <another id> parent -
    tools/call divide    trace <id of its POST /mcp> parent <that span's id>
    POST /mcp            trace <id of the divide call> parent -
    POST /mcp            trace <id> parent -
    ```
66. **Tab 2:** find the call in the server's output by its trace id. Expect one line, the audit line, with `"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736"` and `"tool":"add"`. The request line for that call is in a different trace, so it is not found by this id. Then count the lines that carry any trace id; expect a small number (I saw 7):
    ```bash
    grep 4bf92f3577b34da6a3ce929d0e0e4736 /tmp/mcp-12-4.log
    ```
    ```bash
    grep -c trace_id /tmp/mcp-12-4.log
    ```
67. **Tracing is off by default.** In tab 1 press Ctrl+C, then start the server **without** the endpoint. In tab 2 get a new session id (the header array is still set, so repeat only the second and third commands of step 63), then make the `add` call from step 64 again, `_meta` included. Expect `0` from the `grep`: no `tracing on` line, and no line with an id, even though the call carried a `traceparent`:
    ```bash
    MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory pnpm start:http 2>&1 | tee /tmp/mcp-12-4-off.log
    ```
    ```bash
    grep -c -E 'trace_id|tracing on' /tmp/mcp-12-4-off.log
    ```
68. **A bad setting stops the server.** Press Ctrl+C in tab 1 and Ctrl+C in tab R first. Expect `Invalid configuration:` and a line that names `OTEL_EXPORTER_OTLP_ENDPOINT`, and that the `pw` you typed is not printed. Then the second address, which is not `http(s)`. Each exits with `1`:
    ```bash
    OTEL_EXPORTER_OTLP_ENDPOINT=http://user:pw@127.0.0.1:4319 MCP_SERVER_PORT=4785 pnpm start:http
    ```
    ```bash
    OTEL_EXPORTER_OTLP_ENDPOINT=localhost:4319 MCP_SERVER_PORT=4785 pnpm start:http
    ```

### Part 15: the Docker stack with Jaeger (12.4 steps 11 to 17)

Docker must be running, and the build from step 59 must be current. Use one tab. If you have your own server on port 4771 or 16686, stop it first. Run the kill test (step 73) **before** you stop Jaeger (step 74).

69. **Docker: start the stack with the tracing overlay.** Docker must be running, and the build from step 59 must be current. The first time, Docker pulls the Jaeger image (about 55 MB). If you have your own server on port 4771 or 16686, stop it first. Expect `Healthy` for redis, issuer, server-a, server-b, proxy and jaeger:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml up -d --wait
    ```
70. **Docker: make calls through the proxy.** Auth is on in this stack, so get a token first. Expect a number near 600, then a UUID, then `200` three times (the `add` with a trace context, the `divide`, and an `add` with none):
    ```bash
    TOKEN=$(docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml exec -T issuer node packages/server/build/auth/issuer-cli.js token --sub alice --scope "mcp:tools weather:use"); echo ${#TOKEN}
    ```
    ```bash
    H=(-H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
    ```
    ```bash
    SID=$(curl -si -X POST 'http://localhost:4790/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
    ```
    ```bash
    curl -s -o /dev/null -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    ```
    ```bash
    for body in '{"name":"add","arguments":{"a":2,"b":3},"_meta":{"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}}' '{"name":"divide","arguments":{"a":1,"b":0}}' '{"name":"add","arguments":{"a":1,"b":1}}'; do curl -s -o /dev/null -w '%{http_code}\n' -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":$body}"; done
    ```
71. **Docker: read the traces back from Jaeger.** Wait about 3 seconds first: the overlay sends a batch every second. This asks Jaeger's API (under `/api/v3`; the old `/api/traces` is not in this version) for the last hour of the service and prints one line per span: name, trace id, parent, instance. Expect 8 lines for these 5 requests, on `server-a`, `server-b` or both (nginx alternates). Look for `tools/call add` in trace `4bf92f3577b34da6a3ce929d0e0e4736` with parent `00f067aa0ba902b7`, and `tools/call divide` and the other `tools/call add` each sharing a trace id with a `POST /mcp`:
    ```bash
    curl -s "http://localhost:16686/api/v3/traces?query.service_name=mcp-explorer-server&query.start_time_min=$(date -u -v-1H +%Y-%m-%dT%H:%M:%SZ)&query.start_time_max=$(date -u -v+1H +%Y-%m-%dT%H:%M:%SZ)&query.search_depth=50" | jq -r '.result.resourceSpans[] | . as $r | .scopeSpans[].spans[] | [.name, .traceId, (.parentSpanId // "-"), ($r.resource.attributes[] | select(.key=="service.instance.id") | .value.stringValue)] | @tsv'
    ```
72. **Docker: the log lines match the spans.** Expect the audit line of the `add` call with its trace id, from the server that handled it. You can also open Jaeger's UI with `open http://localhost:16686`, pick the service `mcp-explorer-server` and click **Find Traces** (I did not look at the UI myself, only at its API):
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml logs --no-log-prefix server-a server-b | grep 4bf92f3577b34da6a3ce929d0e0e4736
    ```
73. **Docker: the kill test still passes with tracing on.** (Before 12.6 this had to run before Jaeger was stopped, because stopping Jaeger broke it. It no longer does.) Expect six `PASS` lines and `KILL TEST PASSED`. You may also see a line saying a server already holds a live copy and is being restarted; that is normal:
    ```bash
    node docker/kill-test.mjs
    ```
74. **Docker: a collector that is down does not break requests.** Stop Jaeger, make three more calls, and wait for the warning, which can take 10 to 20 seconds because the exporter retries first. Expect `200` three times, and then, from each server that handled a call, **one** short line such as `tracing: getaddrinfo ENOTFOUND jaeger instance=server-a`, with no `req`, `session` or `trace_id` on it. Do not run the kill test after this step:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml stop jaeger
    ```
    ```bash
    for i in 1 2 3; do curl -s -o /dev/null -w '%{http_code}\n' -X POST 'http://localhost:4790/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"add","arguments":{"a":1,"b":1}}}'; sleep 1.2; done
    ```
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml logs --no-log-prefix server-a server-b | grep 'tracing:'
    ```
75. **Docker: clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml down -v
    ```


### Part 16: build and run the new tests (12.5 steps 1 to 3)
76. **Build.** If `packages/web` stops with a Next.js security notice, run the build again: that has been the cause of the earlier "intermittent" failure, and a second run passed each time.
    ```bash
    pnpm build
    ```
77. **Run the new tests.** Expect `19 passed (19)` for the first and `56 passed (56)` for the second (the config and tracing tests together). None needs Redis:
    ```bash
    pnpm exec vitest run packages/server/test/drain.test.ts packages/server/test/shutdown.test.ts
    ```
    ```bash
    pnpm exec vitest run packages/server/test/config.test.ts packages/server/test/tracing.test.ts
    ```
78. **Run the whole suite.** Expect `420 passed | 24 skipped (444)`. With Redis running and `REDIS_URL=redis://localhost:6379` set, expect `444 passed (444)`:
    ```bash
    pnpm test
    ```

### Part 17: stopping a server that is running a call (12.5 steps 4 to 12)

This part needs the build from step 76. Use three tabs: **S** runs the stand-in for the weather API, **1** runs the server and **2** runs `curl`. Auth is off here, so no token is needed. Each case starts its server in tab 1 and sends a signal from tab 2 with `kill`, which is what Ctrl+C or `docker stop` would send. A step that says "run the block" has to be pasted whole, because its timing matters.
79. **Tab S:** start the slow stand-in for the weather API. Every answer is held for 1 second, so a call for 4 places takes about 4 seconds. Expect `slow stand-in on 4797`:
    ```bash
    node -e "require('http').createServer((q,r)=>setTimeout(()=>r.writeHead(200,{'content-type':'application/json'}).end('{\"current\":{\"temperature_2m\":12.3,\"wind_speed_10m\":4.5},\"current_units\":{\"temperature_2m\":\"°C\",\"wind_speed_10m\":\"km/h\"}}'),1000)).listen(4797,'127.0.0.1',()=>console.log('slow stand-in on 4797'))"
    ```
80. **Tab 1:** start the server with the admin port on, pointed at the stand-in. Expect `server running on http://localhost:4785/mcp (stateful)` and `admin endpoints on http://127.0.0.1:4771 (/healthz, /readyz, /metrics)`:
    ```bash
    MCP_SERVER_PORT=4785 ADMIN_PORT=4771 AUTH_REQUIRED=0 SESSION_STORE=memory OPEN_METEO_URL=http://127.0.0.1:4797 pnpm start:http
    ```
81. **Tab 2:** set the headers and the call you will send, then open a session (expect `SID=[<a UUID>]`), then finish the handshake. `CALL` is a `get_weather_batch` for four places, with a progress token:
    ```bash
    H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'Mcp-Protocol-Version: 2025-11-25')
    CALL='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_weather_batch","arguments":{"locations":[{"name":"P0","latitude":10,"longitude":20},{"name":"P1","latitude":11,"longitude":21},{"name":"P2","latitude":12,"longitude":22},{"name":"P3","latitude":13,"longitude":23}]},"_meta":{"progressToken":"p1"}}}'
    ```
    ```bash
    SID=$(curl -si -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | grep -i '^mcp-session-id:' | awk '{print $2}' | tr -d '\r'); echo "SID=[$SID]"
    ```
    ```bash
    curl -s -o /dev/null -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    ```
82. **Tab 2:** stop the server while the call is running. This one block has to run together, because its timing matters: it starts the call in the background, sends `SIGTERM` to the server one second later, asks the two admin endpoints and the MCP port while it drains, waits for the call, and prints what the call received. Expect: `{"status":"not ready","reason":"shutting down"} [503]`, then `{"status":"ok"} [200]`, then `http 000` (the port refuses), then four `notifications/progress` messages ending in `P3 done`, then a `"result"`:
    ```bash
    (curl -s -N -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "$CALL" > /tmp/mcp-12-5-call.txt &); sleep 1; kill -TERM $(lsof -ti tcp:4785 -sTCP:LISTEN); sleep 0.5
    echo "--- /readyz while draining:"; curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/readyz
    echo "--- /healthz while draining:"; curl -s -w ' [%{http_code}]\n' http://127.0.0.1:4771/healthz
    echo "--- a new connection to the MCP port:"; curl -s -m 2 -o /dev/null -w 'http %{http_code}\n' http://127.0.0.1:4785/mcp
    sleep 4; echo "--- the call's answer:"; cat /tmp/mcp-12-5-call.txt
    ```
83. **Tab 1:** read what the server printed, and check how it ended. Expect these lines (with `req=…`, `session=…` and `instance=…` tails), in this order, and then the prompt back. `shutdown: all requests finished` is about 3 seconds after the `waiting up to` line. Then run the second command and expect `0`:
    ```
    shutdown: SIGTERM, waiting up to 8000ms for 1 request(s) in flight
    {"type":"audit", ... "tool":"get_weather_batch", ... "outcome":"ok", "ms":4031}
    shutdown: all requests finished after 2982ms
    session <id> closed (0 active)
    shutdown: done after 2984ms
    ```
    ```bash
    echo $?
    ```
84. **A call that outlasts the limit is cut.** In tab 1 start a server that waits only half a second. In tab 2 repeat step 81 (a new server has a new session, so run the `SID` and handshake commands again; `H` and `CALL` are still set), then run the block. Expect, in tab 1, `waiting up to 500ms for 1 request(s) in flight`, `500ms is up, cutting 1 request(s) still running` and `done after 510ms, 1 request(s) cut`; in tab 2, `0` or `1` progress messages (the first comes at about 1 second) and `0` results; and `echo $?` in tab 1 gives `1`:
    ```bash
    SHUTDOWN_GRACE_MS=500 MCP_SERVER_PORT=4785 AUTH_REQUIRED=0 SESSION_STORE=memory OPEN_METEO_URL=http://127.0.0.1:4797 pnpm start:http
    ```
    ```bash
    (curl -s -N -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "$CALL" > /tmp/mcp-12-5-call.txt &); sleep 1; kill -INT $(lsof -ti tcp:4785 -sTCP:LISTEN); sleep 3; grep -c 'notifications/progress' /tmp/mcp-12-5-call.txt; grep -c '"result"' /tmp/mcp-12-5-call.txt
    ```
85. **A second signal exits at once.** Start the server as in step 80 (or without the admin port), open a new session as in step 81, and run the block. It sends `SIGINT` twice, half a second apart. In tab 1, expect `waiting up to 8000ms for 1 request(s) in flight`, then `SIGINT again, exiting now`, with no `done after` line, and `echo $?` gives `1`. In tab 1 you can also press Ctrl+C twice yourself. Tab 2 gets no `"result"`:
    ```bash
    (curl -s -N -X POST 'http://127.0.0.1:4785/mcp' "${H[@]}" -H "Mcp-Session-Id: $SID" -d "$CALL" > /tmp/mcp-12-5-call.txt &); sleep 1; PID=$(lsof -ti tcp:4785 -sTCP:LISTEN); kill -INT $PID; sleep 0.5; kill -INT $PID; sleep 1.5; grep -c '"result"' /tmp/mcp-12-5-call.txt
    ```
86. **An idle server leaves at once.** Start the server as in step 80, make no call, and send it `SIGINT` (or press Ctrl+C in tab 1). Expect `shutdown: SIGINT, no requests in flight` and `shutdown: done after 0ms`, the prompt back in well under a second (I measured 0.48 s from the signal to the end, `pnpm` included, not the 8 s of the grace period), and `echo $?` gives `0`:
    ```bash
    kill -INT $(lsof -ti tcp:4785 -sTCP:LISTEN)
    ```
87. **A bad setting stops the server.** Expect `Invalid configuration:` and `- SHUTDOWN_GRACE_MS: must be a whole number, 0 or more`, and the server does not start. It exits with `1`:
    ```bash
    SHUTDOWN_GRACE_MS=soon MCP_SERVER_PORT=4785 pnpm start:http
    ```
    Then stop the stand-in in tab S with Ctrl+C.

### Part 18: the Docker stack, stopped while it runs a call (12.5 steps 13 to 16)

Docker must be running, and the build from step 76 must be current. Use one tab. The stand-in of Part 17 must be stopped first, because the Docker test starts its own on the same port (4797).
88. **Docker: start the stack with the servers pointed at the stand-in.** Docker must be running and the build from step 76 must be current. The stand-in itself is started by the test in the next step, so tab S must be stopped first (it uses the same port, 4797). Expect `Healthy` for redis, issuer, server-a, server-b and proxy:
    ```bash
    OPEN_METEO_URL=http://host.docker.internal:4797 docker compose -f docker/compose.scale.yml up -d --wait
    ```
89. **Docker: run the drain test.** It starts the stand-in, makes a 4-second call through the proxy, stops the instance that runs it, and checks eight things. Expect eight `PASS` lines and `DRAIN TEST PASSED` (the output is shown under Example, from a real run). If it says the servers are not pointed at the stand-in, step 88 was run without the variable:
    ```bash
    node docker/drain-test.mjs
    ```
90. **Docker: the kill test still passes.** Bring the stack back to its normal settings (the real Open-Meteo), then run it. Expect six `PASS` lines and `KILL TEST PASSED`. You may also see a line saying a server already holds a live copy and is being restarted; that is normal:
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
    ```bash
    node docker/kill-test.mjs
    ```
91. **Docker: clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```

### Part 19: the proxy after a server's address changes (12.6 steps 1 to 9)

Docker must be running, and the build from step 76 must be current. Use one tab. This is the case that failed in 12.4: Jaeger is stopped, and the servers restart with new addresses.
92. **Docker: start the stack with the Jaeger overlay.** Expect `Healthy` for every container:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml up -d --wait
    ```
93. **Check that nginx accepts the new file.** Expect `syntax is ok` and `test is successful`:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml exec proxy nginx -t
    ```
94. **Ask the proxy's DNS for the shared name, and list the servers' real addresses.** Expect two `Address:` lines under `Name: mcp-servers`, matching the two servers' addresses (the numbers differ on your machine):
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml exec proxy nslookup mcp-servers 127.0.0.11
    ```
    ```bash
    docker inspect -f '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' docker-server-a-1 docker-server-b-1
    ```
95. **Both servers still get traffic.** Make a token, open 20 sessions, then count how many each server opened. Expect two numbers that add up to 20, both above zero, not equal (mine were 8 and 12):
    ```bash
    T=$(docker compose -f docker/compose.scale.yml exec -T issuer node packages/server/build/auth/issuer-cli.js token --sub alice --scope "mcp:tools weather:use" | tr -d '\r\n')
    ```
    ```bash
    for i in $(seq 1 20); do curl -s -o /dev/null -X POST http://localhost:4790/mcp -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"spread","version":"0"}}}'; sleep 0.15; done
    ```
    ```bash
    docker compose -f docker/compose.scale.yml logs --no-log-prefix server-a | grep -c ' opened'
    ```
    ```bash
    docker compose -f docker/compose.scale.yml logs --no-log-prefix server-b | grep -c ' opened'
    ```
96. **Stop Jaeger.** Its address becomes free, and a restarted server can take it:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml stop jaeger
    ```
97. **Run the kill test three times in a row.** Expect six `PASS` lines and `KILL TEST PASSED` each time, with no wait between runs. A line saying a server already holds a live copy and is being restarted is normal:
    ```bash
    for i in 1 2 3; do node docker/kill-test.mjs; done
    ```
98. **The addresses changed, and it still worked.** Run the list from step 94 again. Expect at least one address to differ from step 94:
    ```bash
    docker inspect -f '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' docker-server-a-1 docker-server-b-1
    ```
99. **The plain stack, with no overlay.** Expect `KILL TEST PASSED`:
    ```bash
    docker compose -f docker/compose.scale.yml -f docker/compose.tracing.yml down -v
    ```
    ```bash
    docker compose -f docker/compose.scale.yml up -d --wait
    ```
    ```bash
    node docker/kill-test.mjs
    ```
100. **Docker: clean up.** `-v` also removes the issuer key:
    ```bash
    docker compose -f docker/compose.scale.yml down -v
    ```
