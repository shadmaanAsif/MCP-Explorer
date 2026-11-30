# #22 — Stage 12: observability (`22-stage-12-observability`)

**Status:** in progress. Steps 12.1 and 12.2 are built, tested by you, committed and pushed. Steps 12.3 and 12.4 are built and committed, and wait for your test runs (see their "Test it yourself" sections). Step 12.5 is planned, nothing built. Plan: [docs/plans/stage-12-observability.md](../plans/stage-12-observability.md).

Stage 12 makes the server something you can **watch** (logs, health, metrics, traces) and something you can **stop cleanly**. Today its only window is plain text on stderr, with nothing that says which session a line belongs to.

## Steps at a glance

| Step | What it builds | Status |
|---|---|---|
| 12.1 | Structured logs: every line carries `req`, `session`, `sub` and `instance` | Built and tested by you; committed and pushed |
| 12.2 | `/healthz` and `/readyz` on an admin port, compose healthchecks | Built; 342 passed and 22 skipped without Redis, 364 of 364 with Redis; tested by you |
| 12.3 | `/metrics` with a fixed set of labels | Built; waiting for your test run |
| 12.4 | OpenTelemetry traces | Built; 399 passed and 24 skipped without Redis, 423 of 423 with Redis; waiting for your test run |
| 12.5 | Graceful shutdown | Planned |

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
- **Spans are sent when the server stops.** `shutdown()` now waits up to 3 seconds to send what is still in the batch, so the last requests before a restart are not lost.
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
- **The flush on stop** was in 12.5 in the plan. It is here because a batch that is never sent loses the last spans, and 12.5 will fold it into the drain.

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
  - **The kill test passed once with Jaeger running, and 3 of 3 on the plain stack (no overlay). With Jaeger stopped it failed in 5 of 5 runs** (`502` or `504` after the owner was stopped). The cause is the proxy and not tracing, and it is in Known limits: nginx looks up the instance names once, and stopping Jaeger freed an address that a restarted server then took.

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
- **Stopping Jaeger broke the proxy's failover, and the cause is nginx, not tracing.** nginx looks up `server-a` and `server-b` once, when it starts, and keeps those addresses. A restarted container is given an address from the free ones on the network. With Jaeger stopped, its address was free, and the kill test's restart of the survivor took it, so nginx kept sending to addresses that now belonged to other containers. I saw this only with Jaeger, and I did not try stopping other containers. I compared the addresses: nginx's error log showed `172.23.0.5` and `172.23.0.6`, while `server-b` was at `172.23.0.3` and `server-a` at `172.23.0.5`. Every request timed out while connecting (`504` or `502`). It is not a tracing problem, and a stopped collector does not break requests (five calls answered `200`). Restarting the proxy (`docker compose -f docker/compose.scale.yml restart proxy`) makes nginx read the names again, but I did not try it, and the kill test restarts a server itself, so it may meet the problem again. The test steps below avoid it by running the kill test **before** stopping Jaeger. A real fix needs nginx to look the names up again on its own, which I did not try.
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
15. **Docker: the kill test still passes with tracing on.** Run it **before** the next step, because stopping Jaeger breaks it (see Known limits: the proxy). Expect six `PASS` lines and `KILL TEST PASSED`. You may also see a line saying a server already holds a live copy and is being restarted; that is normal:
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

## Try it end to end

Steps 12.1 to 12.4 exist so far. This section grows with each step, and the full run-through comes with 12.5. Parts 1 to 6 are 12.1, Parts 7 to 9 are 12.2, Parts 10 to 12 are 12.3 and Parts 13 to 15 are 12.4. Each step's own "Test it yourself" section has the same commands, with the reasoning around them.

Use **two terminal tabs**, or three where a part says so. Tab 1 runs the server, on Node 24 (`nvm use 24.22.2`). Tab 2 sends requests with `curl`. Run every command from the repo root. Each part says which tab to use, what to type and what you should see, and names the matching steps in [Test it yourself (12.1)](#test-it-yourself-121) or [Test it yourself (12.2)](#test-it-yourself-122).

Parts 1 to 9 are 12.1 and 12.2: I ran them, and you ran them too and they work. Parts 10 to 12 are 12.3 and Parts 13 to 15 are 12.4: I ran them, and you have not yet.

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
73. **Docker: the kill test still passes with tracing on.** Run it **before** the next step, because stopping Jaeger breaks it (see Known limits: the proxy). Expect six `PASS` lines and `KILL TEST PASSED`. You may also see a line saying a server already holds a live copy and is being restarted; that is normal:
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
