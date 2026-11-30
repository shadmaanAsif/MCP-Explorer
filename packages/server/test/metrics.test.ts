// Stage 12.3: counters and timings at GET /metrics on the admin port.
//   1. the helpers and the registry, with no server;
//   2. the /metrics route on the admin app;
//   3. the real compiled server: counts match what was sent, labels stay bounded,
//      nothing secret reaches the output, and /metrics is not on the MCP port;
//   4. real Redis (skipped unless REDIS_URL is set): a rebuild and an outage are counted.
import { afterAll, describe, expect, it, vi } from 'vitest';
import { serve } from '@hono/node-server';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createAdminApp } from '../src/admin.js';
import { createKeys, createToken, issuerApp } from '../src/auth/issuer.js';
import { MemoryEventBackend, ScopedEventStore } from '../src/event-store.js';
import { createMetrics, KNOWN_TOOLS, methodLabel, statusClass, toolLabel } from '../src/metrics.js';
import { freePort, startHttpServer, type HttpServer } from './helpers/http-server.js';
import { startTcpForwarder } from './helpers/tcp-forwarder.js';

const REDIS_URL = process.env.REDIS_URL;

/** Reads one sample from the text format, e.g. sample(text, 'mcp_tool_calls_total', { tool: 'add', outcome: 'ok' }). */
function sample(text: string, name: string, labels: Record<string, string> = {}): number | undefined {
  const inner = Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');
  const head = inner ? `${name}{${inner}} ` : `${name} `;
  const line = text.split('\n').find((l) => l.startsWith(head));
  return line === undefined ? undefined : Number(line.slice(head.length));
}

/** How many series (lines) one metric has. Bucket lines are not counted. */
const seriesOf = (text: string, name: string) =>
  text.split('\n').filter((l) => l.startsWith(`${name}{`) || l.startsWith(`${name} `)).length;

// ---- the helpers and the registry ---------------------------------------

describe('the label helpers (Stage 12.3)', () => {
  it('only knows the tools this server registers', () => {
    expect(toolLabel('add')).toBe('add');
    expect(toolLabel('read_file')).toBe('read_file');
    expect(toolLabel('not_a_tool')).toBe('other');
    expect(toolLabel('')).toBe('other');
  });

  it('clamps an unknown HTTP method to "other"', () => {
    expect(methodLabel('POST')).toBe('POST');
    expect(methodLabel('BREW')).toBe('other');
  });

  it('turns a status into its class', () => {
    expect([100, 200, 202, 302, 404, 429, 503].map(statusClass)).toEqual(['1xx', '2xx', '2xx', '3xx', '4xx', '4xx', '5xx']);
  });
});

describe('the registry (Stage 12.3)', () => {
  const make = (activeSessions = () => 0) => createMetrics({ activeSessions, defaultMetrics: false });

  it('counts requests by method and status class, with a duration', async () => {
    const m = make();
    m.request('POST', 200, 0.01);
    m.request('POST', 200, 0.02);
    m.request('GET', 404, 0.001);
    const text = await m.render();
    expect(sample(text, 'mcp_http_requests_total', { method: 'POST', status_class: '2xx' })).toBe(2);
    expect(sample(text, 'mcp_http_requests_total', { method: 'GET', status_class: '4xx' })).toBe(1);
    expect(sample(text, 'mcp_http_request_duration_seconds_count', { method: 'POST', status_class: '2xx' })).toBe(2);
    expect(sample(text, 'mcp_http_request_duration_seconds_sum', { method: 'POST', status_class: '2xx' })).toBeCloseTo(0.03, 5);
  });

  it('counts refusals by reason, from the status code', async () => {
    const m = make();
    [401, 403, 403, 413, 429, 429, 429, 400, 500].forEach((s) => m.request('POST', s, 0));
    const text = await m.render();
    const reason = (r: string) => sample(text, 'mcp_refusals_total', { reason: r });
    expect([reason('unauthorized'), reason('forbidden'), reason('too_large'), reason('rate_limited')]).toEqual([1, 2, 1, 3]);
  });

  it('counts tool calls by tool and outcome, with a duration', async () => {
    const m = make();
    m.toolCall('add', 'ok', 0.002);
    m.toolCall('add', 'ok', 0.004);
    m.toolCall('divide', 'error', 0.001);
    const text = await m.render();
    expect(sample(text, 'mcp_tool_calls_total', { tool: 'add', outcome: 'ok' })).toBe(2);
    expect(sample(text, 'mcp_tool_calls_total', { tool: 'divide', outcome: 'error' })).toBe(1);
    expect(sample(text, 'mcp_tool_call_duration_seconds_count', { tool: 'add' })).toBe(2);
    expect(sample(text, 'mcp_tool_call_duration_seconds_sum', { tool: 'add' })).toBeCloseTo(0.006, 6);
  });

  it('50 made-up tool names add no series: they all land in "other"', async () => {
    const m = make();
    const before = seriesOf(await m.render(), 'mcp_tool_calls_total');
    for (let i = 0; i < 50; i++) m.toolCall(`made_up_${i}`, 'ok', 0);
    const text = await m.render();
    expect(seriesOf(text, 'mcp_tool_calls_total')).toBe(before);
    expect(sample(text, 'mcp_tool_calls_total', { tool: 'other', outcome: 'ok' })).toBe(50);
    expect(text).not.toContain('made_up_');
  });

  it('starts the small fixed sets at 0, so a graph shows "none yet" and not "no data"', async () => {
    const text = await make().render();
    expect(sample(text, 'mcp_refusals_total', { reason: 'rate_limited' })).toBe(0);
    expect(sample(text, 'mcp_stream_events_total', { kind: 'replayed' })).toBe(0);
    expect(sample(text, 'mcp_tool_calls_total', { tool: 'add', outcome: 'error' })).toBe(0);
    expect(sample(text, 'mcp_session_rebuilds_total')).toBe(0);
    expect(sample(text, 'mcp_store_unavailable_total')).toBe(0);
  });

  it('reads the session gauge at scrape time', async () => {
    let n = 0;
    const m = make(() => n);
    expect(sample(await m.render(), 'mcp_sessions_active')).toBe(0);
    n = 3;
    expect(sample(await m.render(), 'mcp_sessions_active')).toBe(3);
  });

  it('keeps registries apart, so two servers in one process do not share counters', async () => {
    const a = make();
    const b = make();
    a.sessionRebuilt();
    expect(sample(await a.render(), 'mcp_session_rebuilds_total')).toBe(1);
    expect(sample(await b.render(), 'mcp_session_rebuilds_total')).toBe(0);
  });

  it('adds the library process metrics by default, and not when asked not to', async () => {
    const withDefaults = await createMetrics({ activeSessions: () => 0 }).render();
    expect(withDefaults).toContain('process_cpu_seconds_total');
    expect(withDefaults).toContain('nodejs_eventloop_lag_seconds');
    expect(await make().render()).not.toContain('process_cpu_seconds_total');
  });

  it('counts events the event store saves and sends again, without the debug log', async () => {
    const m = make();
    const store = new ScopedEventStore(new MemoryEventBackend({ maxEvents: 100, ttlMs: 60_000 }), () => 'S1', undefined, m.streamEvent);
    const first = await store.storeEvent('A', {} as never); // the empty priming event
    await store.storeEvent('A', { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p', progress: 1 } });
    await store.storeEvent('A', { jsonrpc: '2.0', id: 2, result: {} });
    const sent: string[] = [];
    await store.replayEventsAfter(first, { send: async (id) => void sent.push(id) });

    const text = await m.render();
    expect(sample(text, 'mcp_stream_events_total', { kind: 'stored' })).toBe(3);
    // Two real events came after the priming one, and the priming event itself is never sent.
    expect(sent).toHaveLength(2);
    expect(sample(text, 'mcp_stream_events_total', { kind: 'replayed' })).toBe(2);
  });
});

// ---- GET /metrics on the admin app --------------------------------------

describe('GET /metrics on the admin app (Stage 12.3)', () => {
  it('is not there unless given a source', async () => {
    const app = createAdminApp({ isShuttingDown: () => false, checks: [] });
    expect((await app.request('/metrics')).status).toBe(404);
  });

  it('serves the text with its content type and no-store, and only for GET', async () => {
    const app = createAdminApp({
      isShuttingDown: () => false,
      checks: [],
      metrics: { contentType: 'text/plain; version=0.0.4; charset=utf-8', render: async () => 'a_metric 1\n' }
    });
    const res = await app.request('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('a_metric 1\n');
    expect((await app.request('/metrics', { method: 'POST' })).status).toBe(404);
  });

  it('answers 500 with no body when rendering fails, not the error text', async () => {
    const app = createAdminApp({
      isShuttingDown: () => false,
      checks: [],
      metrics: {
        contentType: 'text/plain',
        render: async () => {
          throw new Error('secret detail redis://user:pw@host');
        }
      }
    });
    const res = await app.request('/metrics');
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('');
  });
});

// ---- the real compiled server -------------------------------------------

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

async function openSession(url: string, extra: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...HEADERS, ...extra },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'raw', version: '0' } }
    })
  });
  const sessionId = res.headers.get('mcp-session-id')!;
  await res.text();
  const headers = { ...HEADERS, ...extra, 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': LATEST_PROTOCOL_VERSION };
  await (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).text();
  return { sessionId, headers };
}

let nextId = 10;
const callTool = (url: string, headers: Record<string, string>, name: string, args: unknown = {}) =>
  fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } })
  });

describe('metrics in the real server (Stage 12.3)', () => {
  const servers: HttpServer[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.stop()));
  });

  /** Starts a server with an admin port, and returns a function that scrapes it. */
  const start = async (env: Record<string, string> = {}) => {
    const adminPort = await freePort();
    const server = await startHttpServer({ SESSION_STORE: 'memory', ADMIN_PORT: String(adminPort), ...env });
    servers.push(server);
    // The MCP port is up first; the admin listener reports a moment later.
    await vi.waitFor(() => expect(server.logs()).toContain('admin endpoints on'), { timeout: 5000 });
    const scrape = async () => (await fetch(`http://127.0.0.1:${adminPort}/metrics`)).text();
    return { server, scrape, adminPort };
  };

  it('counts a known mix of calls, and the session gauge follows the session', async () => {
    const { server, scrape } = await start();
    expect(sample(await scrape(), 'mcp_sessions_active')).toBe(0);

    const { sessionId, headers } = await openSession(server.url);
    await (await callTool(server.url, headers, 'add', { a: 2, b: 3 })).text();
    await (await callTool(server.url, headers, 'add', { a: 1, b: 1 })).text();
    await (await callTool(server.url, headers, 'divide', { a: 1, b: 0 })).text();

    const text = await scrape();
    expect(sample(text, 'mcp_tool_calls_total', { tool: 'add', outcome: 'ok' })).toBe(2);
    expect(sample(text, 'mcp_tool_calls_total', { tool: 'divide', outcome: 'error' })).toBe(1);
    expect(sample(text, 'mcp_tool_call_duration_seconds_count', { tool: 'add' })).toBe(2);
    // initialize, initialized and three calls are 2xx; none were refused.
    expect(sample(text, 'mcp_http_requests_total', { method: 'POST', status_class: '2xx' })).toBe(5);
    expect(sample(text, 'mcp_sessions_active')).toBe(1);

    // Ending the session closes it here, and the gauge goes back down.
    const del = await fetch(server.url, { method: 'DELETE', headers });
    expect(del.status).toBe(200);
    await vi.waitFor(async () => expect(sample(await scrape(), 'mcp_sessions_active')).toBe(0));
    expect(sessionId).toBeTruthy();
  });

  it('50 made-up tool names add no series, and the names appear nowhere', async () => {
    const { server, scrape } = await start();
    const { headers } = await openSession(server.url);
    const before = seriesOf(await scrape(), 'mcp_tool_calls_total');
    for (let i = 0; i < 50; i++) await (await callTool(server.url, headers, `made_up_tool_${i}`)).text();

    const text = await scrape();
    expect(seriesOf(text, 'mcp_tool_calls_total')).toBe(before);
    expect(sample(text, 'mcp_tool_calls_total', { tool: 'other', outcome: 'error' })).toBe(50);
    expect(text).not.toContain('made_up_tool');
  });

  it('serves /metrics on the admin port only, and an arbitrary path or method adds no series', async () => {
    const { server, scrape, adminPort } = await start();
    const mcpBase = server.url.replace('/mcp', '');
    expect((await fetch(`${mcpBase}/metrics`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${adminPort}/mcp`)).status).toBe(404);

    // The /metrics probe above was already a GET 404 on the MCP port, so that series exists.
    const labels = { method: 'GET', status_class: '4xx' };
    const beforeText = await scrape();
    const seriesBefore = seriesOf(beforeText, 'mcp_http_requests_total');
    const countBefore = sample(beforeText, 'mcp_http_requests_total', labels)!;
    for (let i = 0; i < 20; i++) await (await fetch(`${mcpBase}/made-up-path-${i}`)).text();
    // Twenty different paths are twenty more counts in the same series: the path is not a label.
    const after = await scrape();
    expect(seriesOf(after, 'mcp_http_requests_total')).toBe(seriesBefore);
    expect(sample(after, 'mcp_http_requests_total', labels)).toBe(countBefore + 20);
    expect(after).not.toContain('made-up-path');
  });

  it('counts a body that is too large and requests over the rate limit', async () => {
    const { server, scrape } = await start({ MAX_BODY_BYTES: '100', RATE_LIMIT_PER_MINUTE: '3' });
    // The size check runs before the rate limit, so this one is not counted against it.
    const big = await fetch(server.url, { method: 'POST', headers: HEADERS, body: 'x'.repeat(500) });
    expect(big.status).toBe(413);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await fetch(server.url, { method: 'POST', headers: HEADERS, body: '{}' });
      statuses.push(res.status);
      await res.text();
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);

    const text = await scrape();
    expect(sample(text, 'mcp_refusals_total', { reason: 'too_large' })).toBe(1);
    expect(sample(text, 'mcp_refusals_total', { reason: 'rate_limited' })).toBe(2);
    expect(sample(text, 'mcp_refusals_total', { reason: 'unauthorized' })).toBe(0);
  });

  it('with auth on, counts 401 and 403, and no label or value holds the token, the caller or the session', async () => {
    const keys = await createKeys();
    const app = issuerApp(keys);
    const issuer = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const i = serve({ fetch: (r) => app.fetch(r), port: 0, hostname: '127.0.0.1' }, () => resolve(i));
    });
    const issuerUrl = `http://127.0.0.1:${(issuer as unknown as { address(): { port: number } }).address().port}`;
    try {
      const { server, scrape } = await start({ AUTH_REQUIRED: '1', ISSUER_URL: issuerUrl, MCP_SERVER_URL: '' });
      const audience = server.url.replace('127.0.0.1', 'localhost');
      const token = await createToken(keys, { issuer: issuerUrl, subject: 'alice-the-caller', audience, scope: 'mcp:tools weather:use' });
      const { sessionId, headers } = await openSession(server.url, { Authorization: `Bearer ${token}` });
      await (await callTool(server.url, headers, 'add', { a: 2, b: 3 })).text();

      // No token: 401. A tool the token has no scope for (review:read): 403. A made-up
      // name needs a scope nobody has, so with auth on it is refused too and never counted.
      expect((await fetch(server.url, { method: 'POST', headers: HEADERS, body: '{}' })).status).toBe(401);
      expect((await callTool(server.url, headers, 'read_file', { path: 'x' })).status).toBe(403);
      expect((await callTool(server.url, headers, 'made_up_tool_1')).status).toBe(403);

      const text = await scrape();
      expect(sample(text, 'mcp_refusals_total', { reason: 'unauthorized' })).toBe(1);
      expect(sample(text, 'mcp_refusals_total', { reason: 'forbidden' })).toBe(2);
      expect(sample(text, 'mcp_tool_calls_total', { tool: 'add', outcome: 'ok' })).toBe(1);
      expect(sample(text, 'mcp_tool_calls_total', { tool: 'other', outcome: 'error' })).toBe(0);

      for (const secret of [token, sessionId, 'alice-the-caller', 'made_up_tool']) expect(text).not.toContain(secret);
      // No label could carry them either: on our own metrics the label names are a fixed
      // list ("le" is the histogram bucket bound). The library's process metrics are not ours.
      const ours = text.split('\n').filter((l) => l.startsWith('mcp_'));
      const labelNames = new Set(ours.flatMap((l) => [...l.matchAll(/[{,]([a-z_]+)="/g)].map((m) => m[1])));
      expect([...labelNames].sort()).toEqual(['kind', 'le', 'method', 'outcome', 'reason', 'status_class', 'tool']);
    } finally {
      issuer.close();
    }
  });

  it('counts events saved for resuming when resumable streams are on', async () => {
    const { server, scrape } = await start({ RESUMABLE_STREAMS: '1' });
    const { headers } = await openSession(server.url);
    await (await callTool(server.url, headers, 'add', { a: 2, b: 3 })).text();
    const text = await scrape();
    expect(sample(text, 'mcp_stream_events_total', { kind: 'stored' })).toBeGreaterThan(0);
    expect(sample(text, 'mcp_stream_events_total', { kind: 'replayed' })).toBe(0);
  });

  it('lists exactly the tools in KNOWN_TOOLS, so a new tool cannot silently become "other"', async () => {
    const { server } = await start();
    const { headers } = await openSession(server.url);
    const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }) });
    const text = await res.text();
    const json = text.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? text;
    const listed = (JSON.parse(json).result.tools as { name: string }[]).map((t) => t.name).sort();
    expect(listed).toEqual([...KNOWN_TOOLS].sort());
  });
});

// ---- real Redis ---------------------------------------------------------

describe.skipIf(!REDIS_URL)('metrics with real Redis (Stage 12.3)', () => {
  const servers: HttpServer[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.stop()));
  });

  const startOn = async (redisUrl: string) => {
    const adminPort = await freePort();
    const server = await startHttpServer({ SESSION_STORE: 'redis', REDIS_URL: redisUrl, ADMIN_PORT: String(adminPort) });
    servers.push(server);
    await vi.waitFor(() => expect(server.logs()).toContain('admin endpoints on'), { timeout: 5000 });
    const scrape = async () => (await fetch(`http://127.0.0.1:${adminPort}/metrics`)).text();
    return { server, scrape };
  };

  it('counts a session rebuilt from the store on the instance that did not open it', async () => {
    const a = await startOn(REDIS_URL!);
    const b = await startOn(REDIS_URL!);
    const { headers } = await openSession(a.server.url);
    expect(sample(await b.scrape(), 'mcp_session_rebuilds_total')).toBe(0);

    // B has no live copy of this session: it rebuilds one from Redis.
    const res = await callTool(b.server.url, headers, 'add', { a: 2, b: 3 });
    expect(res.status).toBe(200);
    await res.text();

    expect(sample(await b.scrape(), 'mcp_session_rebuilds_total')).toBe(1);
    expect(sample(await a.scrape(), 'mcp_session_rebuilds_total')).toBe(0);
    expect(sample(await b.scrape(), 'mcp_tool_calls_total', { tool: 'add', outcome: 'ok' })).toBe(1);
  });

  it('counts a request answered 503 because Redis cannot be reached', async () => {
    const redis = new URL(REDIS_URL!);
    const forwarder = await startTcpForwarder({ host: redis.hostname, port: Number(redis.port || 6379) });
    try {
      const { server, scrape } = await startOn(`redis://127.0.0.1:${forwarder.port}`);
      const { headers } = await openSession(server.url);
      expect(sample(await scrape(), 'mcp_store_unavailable_total')).toBe(0);

      await forwarder.down();
      let status = 0;
      await vi.waitFor(
        async () => {
          const res = await callTool(server.url, headers, 'add', { a: 1, b: 1 });
          status = res.status;
          await res.text();
          expect(status).toBe(503);
        },
        { timeout: 15_000, interval: 300 }
      );

      const text = await scrape();
      expect(sample(text, 'mcp_store_unavailable_total')).toBeGreaterThanOrEqual(1);
      expect(sample(text, 'mcp_http_requests_total', { method: 'POST', status_class: '5xx' })).toBeGreaterThanOrEqual(1);
      expect(text).not.toContain(`127.0.0.1:${forwarder.port}`);
    } finally {
      await forwarder.close();
    }
  }, 45_000);
});
