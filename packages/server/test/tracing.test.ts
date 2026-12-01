// Stage 12.4: traces. Two kinds of test.
//
//  1. In-process: the real MCP client and server joined in memory, with the SDK's own
//     in-memory exporter catching the spans. This is where the shape of a span is checked
//     (name, kind, attributes, parent, link, status), and where the plan's open question is
//     settled: does `_meta.traceparent` really reach the tool handler through the SDK?
//  2. A real compiled server (build/http.js) that sends spans over OTLP/HTTP to a fake
//     collector in this file. That proves the whole path: config -> SDK -> exporter ->
//     wire format, plus what happens when the collector is down or the server is stopped.
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { auditEvent, type AuditEvent } from '../src/audit.js';
import { createServer } from '../src/create-server.js';
import { activeTrace, createLogger, runWithContext } from '../src/log.js';
import { startTracing, tracesUrl, tracingEnabled, traceRequest, traceToolCall, type Tracing } from '../src/tracing.js';
import { freePort, startHttpServer, type HttpServer } from './helpers/http-server.js';
import { startWeatherStub, type WeatherStub } from './helpers/stub-weather.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A W3C trace context: version-traceid-parentspanid-flags.
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;

// ---- in-process: the shape of a span ---------------------------------------

describe('tracing off (the default)', () => {
  it('creates no SDK when there is no endpoint, and wraps nothing', async () => {
    expect(startTracing({ serviceName: 'svc', instance: 'i1' })).toBeUndefined();
    expect(tracingEnabled()).toBe(false);
    // The global API is the built-in no-op: a span from it records nothing.
    expect(trace.getTracer('x').startSpan('y').isRecording()).toBe(false);
    // The wrappers just call what they wrap.
    expect(await traceToolCall({ params: { name: 'add' } }, undefined, async () => 'result')).toBe('result');
    expect(await traceRequest({ method: 'POST', path: '/mcp', headers: new Headers() }, async () => 'done')).toBe('done');
    expect(activeTrace()).toBeUndefined();
  });

  it('adds the OTLP signal path to the base address, once', () => {
    expect(tracesUrl('http://localhost:4318')).toBe('http://localhost:4318/v1/traces');
    expect(tracesUrl('http://collector:4318/')).toBe('http://collector:4318/v1/traces');
  });
});

describe('spans (in-process, real client and server)', () => {
  let exporter: InMemorySpanExporter;
  let tracing: Tracing | undefined;
  const audits: AuditEvent[] = [];
  const open: Client[] = [];

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    tracing = startTracing({ serviceName: 'test-svc', instance: 'inst-1', exporter });
    audits.length = 0;
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((c) => c.close()));
    await tracing?.shutdown();
  });

  // The server gets the audit sink, as the HTTP server does: the same wrapper that audits a
  // call also opens its span.
  async function connect() {
    const server = createServer({}, (event) => audits.push(event));
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    open.push(client);
    return client;
  }
  const spans = (): ReadableSpan[] => exporter.getFinishedSpans();
  const spanNamed = (name: string) => {
    const found = spans().find((s) => s.name === name);
    if (!found) throw new Error(`no span "${name}"; have: ${spans().map((s) => s.name).join(', ')}`);
    return found;
  };

  it('a tools/call makes one SERVER span named after the tool, with the MCP attributes', async () => {
    const client = await connect();
    await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } });

    expect(spans()).toHaveLength(1);
    const span = spanNamed('tools/call add');
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.attributes).toMatchObject({
      'mcp.method.name': 'tools/call',
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'add'
    });
    // The id of the JSON-RPC request is recorded as text. The session id is only set over
    // HTTP (the in-memory transport has none).
    expect(typeof span.attributes['jsonrpc.request.id']).toBe('string');
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    // The service and instance travel with every span.
    expect(span.resource.attributes).toMatchObject({ 'service.name': 'test-svc', 'service.instance.id': 'inst-1' });
  });

  it('records no argument and no result anywhere on the span', async () => {
    const client = await connect();
    // 4242.5 and 8181.25 are numbers nothing else in a span would contain.
    await client.callTool({ name: 'add', arguments: { a: 4242.5, b: 8181.25 } });
    const text = JSON.stringify(
      spans().map((s) => ({ n: s.name, a: s.attributes, e: s.events, l: s.links, st: s.status }))
    );
    expect(text).not.toContain('4242');
    expect(text).not.toContain('8181');
    expect(text).not.toContain('12423.75'); // the sum, i.e. the result
  });

  it('a traceparent in _meta reaches the handler and becomes the parent (the open question of the plan)', async () => {
    const client = await connect();
    await client.callTool({ name: 'add', arguments: { a: 1, b: 1 }, _meta: { traceparent: TRACEPARENT } });
    const span = spanNamed('tools/call add');
    expect(span.spanContext().traceId).toBe(TRACE_ID);
    expect(span.parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
    expect(span.parentSpanContext?.isRemote).toBe(true);
  });

  it('with no _meta context, the span is a child of the active (HTTP request) span, and has no link', async () => {
    const client = await connect();
    let requestSpanId = '';
    await traceRequest({ method: 'POST', path: '/mcp', headers: new Headers() }, async (done) => {
      requestSpanId = trace.getActiveSpan()!.spanContext().spanId;
      await client.callTool({ name: 'add', arguments: { a: 1, b: 1 } });
      done(200);
    });
    const request = spanNamed('POST /mcp');
    const tool = spanNamed('tools/call add');
    expect(tool.spanContext().traceId).toBe(request.spanContext().traceId);
    expect(tool.parentSpanContext?.spanId).toBe(requestSpanId);
    expect(tool.links).toHaveLength(0);
  });

  it('when _meta carries a context AND an HTTP span is active, _meta is the parent and the HTTP span is a link', async () => {
    const client = await connect();
    await traceRequest({ method: 'POST', path: '/mcp', headers: new Headers() }, async (done) => {
      await client.callTool({ name: 'add', arguments: { a: 1, b: 1 }, _meta: { traceparent: TRACEPARENT } });
      done(200);
    });
    const request = spanNamed('POST /mcp');
    const tool = spanNamed('tools/call add');
    expect(tool.spanContext().traceId).toBe(TRACE_ID);
    expect(tool.parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
    expect(tool.links).toHaveLength(1);
    expect(tool.links[0].context.spanId).toBe(request.spanContext().spanId);
    expect(tool.links[0].context.traceId).toBe(request.spanContext().traceId);
  });

  it('a _meta traceparent with flags 00 ("not sampled") makes no span, but the log lines still carry its ids', async () => {
    const client = await connect();
    await client.callTool({ name: 'add', arguments: { a: 1, b: 1 }, _meta: { traceparent: `00-${TRACE_ID}-${PARENT_SPAN_ID}-00` } });
    expect(spans()).toHaveLength(0);
    // The audit line is still written inside the (unrecorded) span, so it keeps the trace id.
    expect(audits[0]?.trace_id).toBe(TRACE_ID);
  });

  it('a malformed traceparent is ignored, not trusted', async () => {
    const client = await connect();
    await client.callTool({ name: 'add', arguments: { a: 1, b: 1 }, _meta: { traceparent: 'not-a-traceparent' } });
    const span = spanNamed('tools/call add');
    expect(span.spanContext().traceId).not.toBe(TRACE_ID);
    expect(span.parentSpanContext).toBeUndefined();
  });

  it('a tool name we do not know is not put in the span name or attributes', async () => {
    const client = await connect();
    // Auth is off here, so the call reaches the handler and the SDK answers "not found".
    await client.callTool({ name: 'made-up-tool-9f3a', arguments: {} }).catch(() => {});
    expect(spans()).toHaveLength(1);
    const span = spans()[0];
    expect(span.name).toBe('tools/call');
    expect(span.attributes['gen_ai.tool.name']).toBeUndefined();
    expect(JSON.stringify([span.name, span.attributes])).not.toContain('made-up-tool');
    expect(new Set(spans().map((s) => s.name)).size).toBe(1);
  });

  it('a tool that reports failure (isError) gets error.type tool_error and an ERROR status', async () => {
    const client = await connect();
    await client.callTool({ name: 'divide', arguments: { a: 1, b: 0 } });
    const span = spanNamed('tools/call divide');
    expect(span.attributes['error.type']).toBe('tool_error');
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
  });

  it('a JSON-RPC error that is the caller\'s fault is recorded but is not an ERROR; others are', async () => {
    // -32602 (invalid params, also "unknown tool") is the caller's fault by the conventions.
    await expect(
      traceToolCall({ params: { name: 'add' } }, undefined, () => Promise.reject(Object.assign(new Error('bad'), { code: -32602 })))
    ).rejects.toThrow('bad');
    await expect(
      traceToolCall({ params: { name: 'add' } }, undefined, () => Promise.reject(Object.assign(new Error('boom'), { code: -32603 })))
    ).rejects.toThrow('boom');

    const [callerFault, internal] = spans();
    expect(callerFault.attributes['rpc.status_code']).toBe('-32602');
    expect(callerFault.attributes['error.type']).toBeUndefined();
    expect(callerFault.status.code).toBe(SpanStatusCode.UNSET);
    expect(internal.attributes['rpc.status_code']).toBe('-32603');
    expect(internal.attributes['error.type']).toBe('-32603');
    expect(internal.status.code).toBe(SpanStatusCode.ERROR);
  });

  it('a thrown error gets its class name as error.type, and its message is not recorded', async () => {
    await expect(
      traceToolCall({ params: { name: 'add' } }, undefined, () => Promise.reject(new TypeError('secret input 99887')))
    ).rejects.toThrow(TypeError);
    const span = spans()[0];
    expect(span.attributes['error.type']).toBe('TypeError');
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.status.message).toBeUndefined();
    expect(span.events).toHaveLength(0); // no recordException: its message and stack could hold input
    expect(JSON.stringify(span.attributes)).not.toContain('99887');
  });

  it('the audit line written for a call carries the call\'s trace id', async () => {
    const client = await connect();
    await client.callTool({ name: 'add', arguments: { a: 1, b: 1 }, _meta: { traceparent: TRACEPARENT } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ tool: 'add', decision: 'allowed', outcome: 'ok', trace_id: TRACE_ID });
  });

  it('an audit line written outside any span has no trace id', () => {
    const events: AuditEvent[] = [];
    auditEvent({ sub: null, session: null, tool: 'add', decision: 'denied', missing: ['x'] }, (e) => events.push(e));
    expect(events[0]).not.toHaveProperty('trace_id');
  });
});

describe('HTTP request span (in-process)', () => {
  let exporter: InMemorySpanExporter;
  let tracing: Tracing | undefined;
  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    tracing = startTracing({ serviceName: 's', instance: 'i', exporter });
  });
  afterEach(async () => {
    await tracing?.shutdown();
  });
  const run = (method: string, path: string, status: number, headers = new Headers()) =>
    traceRequest({ method, path, headers }, async (done) => done(status));
  const only = () => exporter.getFinishedSpans()[0];

  it('names the span after the method and the route, and records the status', async () => {
    await run('POST', '/mcp', 200);
    expect(only().name).toBe('POST /mcp');
    expect(only().kind).toBe(SpanKind.SERVER);
    expect(only().attributes).toMatchObject({
      'http.request.method': 'POST',
      'http.route': '/mcp',
      'http.response.status_code': 200
    });
    expect(only().status.code).toBe(SpanStatusCode.UNSET);
  });

  it('only a 5xx is an ERROR: a 401 or a 404 is the caller\'s doing', async () => {
    await run('POST', '/mcp', 401);
    await run('GET', '/nope', 404);
    await run('POST', '/mcp', 500);
    const [a, b, c] = exporter.getFinishedSpans();
    expect([a.status.code, b.status.code, c.status.code]).toEqual([
      SpanStatusCode.UNSET,
      SpanStatusCode.UNSET,
      SpanStatusCode.ERROR
    ]);
  });

  it('a path or a method a caller invents never becomes part of a span name', async () => {
    await run('POST', '/made-up-path-3c1d', 404);
    await run('BREW', '/mcp', 405);
    const [a, b] = exporter.getFinishedSpans();
    expect(a.name).toBe('POST');
    expect(a.attributes['http.route']).toBeUndefined();
    expect(JSON.stringify([a.name, a.attributes])).not.toContain('made-up-path');
    expect(b.name).toBe('HTTP /mcp');
    expect(b.attributes['http.request.method']).toBe('_OTHER');
  });

  it('continues the caller\'s trace when the request has a traceparent header', async () => {
    await run('POST', '/mcp', 200, new Headers({ traceparent: TRACEPARENT }));
    expect(only().spanContext().traceId).toBe(TRACE_ID);
    expect(only().parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
  });

  it('records nothing when the caller says "not sampled" (flags 00): the default sampler follows the caller', async () => {
    await run('POST', '/mcp', 200, new Headers({ traceparent: `00-${TRACE_ID}-${PARENT_SPAN_ID}-00` }));
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it('starts a new trace when there is none, and when the header is malformed', async () => {
    await run('POST', '/mcp', 200);
    await run('POST', '/mcp', 200, new Headers({ traceparent: 'garbage' }));
    const [a, b] = exporter.getFinishedSpans();
    expect(a.parentSpanContext).toBeUndefined();
    expect(b.parentSpanContext).toBeUndefined();
    expect(a.spanContext().traceId).not.toBe(b.spanContext().traceId);
  });

  it('an error thrown inside is recorded by class name only, then rethrown', async () => {
    await expect(
      traceRequest({ method: 'POST', path: '/mcp', headers: new Headers() }, async () => {
        throw new RangeError('input 55443');
      })
    ).rejects.toThrow(RangeError);
    expect(only().attributes['error.type']).toBe('RangeError');
    expect(only().status.code).toBe(SpanStatusCode.ERROR);
    expect(only().events).toHaveLength(0);
  });
});

describe('log lines inside a span', () => {
  let tracing: Tracing | undefined;
  beforeEach(() => {
    tracing = startTracing({ serviceName: 's', instance: 'i', exporter: new InMemorySpanExporter() });
  });
  afterEach(async () => {
    await tracing?.shutdown();
  });

  it('carry the trace id and the id of the span they are written in, and the inner span wins', async () => {
    const lines: string[] = [];
    const logger = createLogger({ instance: 'i', format: 'json' }, (l) => lines.push(l));
    logger.info('outside');
    let outerSpan = '';
    await traceRequest({ method: 'POST', path: '/mcp', headers: new Headers() }, async () => {
      outerSpan = trace.getActiveSpan()!.spanContext().spanId;
      logger.info('in request');
      await runWithContext({ req: 'r1' }, () =>
        traceToolCall({ params: { name: 'add' } }, undefined, async () => {
          await sleep(5); // across an await, like a real call
          logger.info('in tool');
        })
      );
    });
    const [outside, inRequest, inTool] = lines.map((l) => JSON.parse(l));
    expect(outside).not.toHaveProperty('trace_id');
    expect(inRequest.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(inRequest.span_id).toBe(outerSpan);
    expect(inTool.trace_id).toBe(inRequest.trace_id);
    expect(inTool.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(inTool.span_id).not.toBe(inRequest.span_id);
  });

  it('a detached line inside a span carries no ids (background work must not wear a request\'s)', async () => {
    const lines: string[] = [];
    const logger = createLogger({ instance: 'i', format: 'json' }, (l) => lines.push(l));
    await traceRequest({ method: 'POST', path: '/mcp', headers: new Headers() }, async () => {
      logger.warn('background', { detached: true });
      logger.warn('foreground');
    });
    const [background, foreground] = lines.map((l) => JSON.parse(l));
    expect(background).not.toHaveProperty('trace_id');
    expect(background).not.toHaveProperty('span_id');
    expect(foreground.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('show up in the text format as key=value, in a fixed place', async () => {
    const lines: string[] = [];
    const logger = createLogger({ instance: 'i' }, (l) => lines.push(l));
    await traceRequest({ method: 'POST', path: '/mcp', headers: new Headers() }, async () => {
      logger.info('hello');
    });
    expect(lines[0]).toMatch(/^\[mcp-demo\] hello trace_id=[0-9a-f]{32} span_id=[0-9a-f]{16} instance=i$/);
  });
});

// ---- a real server, a fake collector ---------------------------------------

type Received = { url: string; contentType: string; body: string };
type OtlpSpan = {
  name: string;
  kind: number;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes?: { key: string; value: Record<string, string> }[];
  links?: { traceId: string; spanId: string }[];
  status?: { code?: number };
};
type Exported = { service: string; instance: string; span: OtlpSpan };

// A collector that remembers what it was sent and says "ok" to OTLP/HTTP.
async function startCollector() {
  const received: Received[] = [];
  const server: Server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        url: req.url ?? '',
        contentType: String(req.headers['content-type']),
        body: Buffer.concat(chunks).toString('utf8')
      });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const attr = (list: { key: string; value: Record<string, string> }[] = [], key: string) =>
    Object.values(list.find((a) => a.key === key)?.value ?? {})[0];
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    /** Every span sent so far, with the resource it came from. */
    spans(): Exported[] {
      const out: Exported[] = [];
      for (const r of received) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const doc = JSON.parse(r.body) as any;
        for (const rs of doc.resourceSpans ?? []) {
          for (const scope of rs.scopeSpans ?? []) {
            for (const span of scope.spans ?? []) {
              out.push({
                service: attr(rs.resource?.attributes, 'service.name'),
                instance: attr(rs.resource?.attributes, 'service.instance.id'),
                span
              });
            }
          }
        }
      }
      return out;
    },
    attr,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

async function rpc(url: string, headers: Record<string, string>, body: unknown) {
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
}
async function openSession(url: string) {
  const res = await rpc(url, HEADERS, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'raw', version: '0' } }
  });
  const sessionId = res.headers.get('mcp-session-id')!;
  await res.text();
  const headers = { ...HEADERS, 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': LATEST_PROTOCOL_VERSION };
  await (await rpc(url, headers, { jsonrpc: '2.0', method: 'notifications/initialized' })).text();
  return { sessionId, headers };
}
const callTool = (url: string, headers: Record<string, string>, name: string, args: unknown, meta?: unknown) =>
  rpc(url, headers, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) }
  });

async function waitFor<T>(find: () => T | undefined, what: string, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = find();
    if (found !== undefined) return found;
    await sleep(25);
  }
  throw new Error(`never saw ${what}`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Line = Record<string, any>;
function jsonLines(logs: string): Line[] {
  const parts = logs.split('\n');
  if (!logs.endsWith('\n')) parts.pop();
  return parts.filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l));
}

describe('a real server sending spans to a collector', () => {
  let stub: WeatherStub;
  let collector: Awaited<ReturnType<typeof startCollector>>;
  const servers: HttpServer[] = [];
  const start = async (env: Record<string, string> = {}) => {
    const s = await startHttpServer({
      OPEN_METEO_URL: stub.url,
      WEATHER_FETCH_TIMEOUT_MS: '600',
      WEATHER_RETRY_BASE_DELAY_MS: '10',
      LOG_FORMAT: 'json',
      LOG_LEVEL: 'debug',
      ...env
    });
    servers.push(s);
    return s;
  };
  const withTracing = (env: Record<string, string> = {}) =>
    start({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OTEL_BSP_SCHEDULE_DELAY: '50', ...env });

  beforeAll(async () => {
    stub = await startWeatherStub();
    collector = await startCollector();
  });
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.stop()));
    await collector.close();
    await stub.close();
  });
  // Each test looks for its own trace id, so spans left by an earlier test do not matter.
  const traceIdOfNewCall = () => [...Array(32)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');

  it('sends a tools/call span and a request span, over OTLP/HTTP JSON, to /v1/traces', async () => {
    const s = await withTracing({ OTEL_SERVICE_NAME: 'tracing-test-svc', INSTANCE_ID: 'inst-x' });
    expect(s.logs()).toContain(`tracing on, sending spans to ${collector.url} as service tracing-test-svc`);
    const { sessionId, headers } = await openSession(s.url);
    const traceId = traceIdOfNewCall();
    const res = await callTool(s.url, headers, 'add', { a: 2, b: 3 }, { traceparent: `00-${traceId}-${PARENT_SPAN_ID}-01` });
    expect(res.status).toBe(200);
    await res.text();

    const tool = await waitFor(
      () => collector.spans().find((e) => e.span.traceId === traceId && e.span.name === 'tools/call add'),
      'the tool span'
    );
    expect(collector.received.every((r) => r.url === '/v1/traces' && r.contentType.includes('json'))).toBe(true);
    expect(tool.service).toBe('tracing-test-svc');
    expect(tool.instance).toBe('inst-x'); // the same value the log lines carry as `instance`
    expect(tool.span.kind).toBe(2); // SERVER
    expect(tool.span.parentSpanId).toBe(PARENT_SPAN_ID);
    expect(collector.attr(tool.span.attributes, 'mcp.session.id')).toBe(sessionId);
    expect(collector.attr(tool.span.attributes, 'gen_ai.tool.name')).toBe('add');
    // The HTTP request span of the same call is in ANOTHER trace (the client's trace is the
    // tool span's parent), and the tool span links to it.
    const link = tool.span.links?.[0];
    expect(link).toBeDefined();
    const request = collector.spans().find((e) => e.span.spanId === link!.spanId);
    expect(request?.span.name).toBe('POST /mcp');
    expect(request?.span.kind).toBe(2);
    expect(request?.span.traceId).not.toBe(traceId);
    // OTLP JSON writes a 64-bit integer as a string or a number, depending on the encoder.
    expect(String(collector.attr(request?.span.attributes, 'http.response.status_code'))).toBe('200');
  });

  it('an HTTP traceparent header continues the caller\'s trace for the request span', async () => {
    const s = await withTracing();
    const traceId = traceIdOfNewCall();
    const res = await fetch(s.url, {
      method: 'POST',
      headers: { ...HEADERS, traceparent: `00-${traceId}-${PARENT_SPAN_ID}-01` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'raw', version: '0' } } })
    });
    await res.text();
    const request = await waitFor(
      () => collector.spans().find((e) => e.span.traceId === traceId && e.span.name === 'POST /mcp'),
      'the request span'
    );
    expect(request.span.parentSpanId).toBe(PARENT_SPAN_ID);
  });

  it('the log lines and the audit line of a call carry the ids of the spans that were sent', async () => {
    const s = await withTracing();
    const { headers } = await openSession(s.url);
    const traceId = traceIdOfNewCall();
    await (await callTool(s.url, headers, 'add', { a: 2, b: 3 }, { traceparent: `00-${traceId}-${PARENT_SPAN_ID}-01` })).text();

    const tool = await waitFor(
      () => collector.spans().find((e) => e.span.traceId === traceId && e.span.name === 'tools/call add'),
      'the tool span'
    );
    const lines = jsonLines(s.logs());
    // The tool's own debug line and the audit line are written inside the tool span.
    const toolLine = lines.find((l) => l.msg === 'add called with a=2, b=3' && l.trace_id === traceId);
    expect(toolLine?.span_id).toBe(tool.span.spanId);
    const audit = lines.find((l) => l.type === 'audit' && l.trace_id === traceId);
    expect(audit).toMatchObject({ tool: 'add', decision: 'allowed' });
    // The request line is written inside the request span, which is in the other trace.
    const link = tool.span.links![0];
    const requestLine = lines.find((l) => l.span_id === link.spanId && /^POST \/mcp 200 /.test(l.msg));
    expect(requestLine?.trace_id).toBe(link.traceId);
  });

  it('never sends an argument or a result, and a made-up tool name stays out of every span', async () => {
    const s = await withTracing();
    const { headers } = await openSession(s.url);
    const traceId = traceIdOfNewCall();
    // 12.3456 and 65.4321 are the arguments. (The result holds the stub's weather text.)
    await (await callTool(s.url, headers, 'get_weather', { latitude: 12.3456, longitude: 65.4321 }, { traceparent: `00-${traceId}-${PARENT_SPAN_ID}-01` })).text();
    await (await callTool(s.url, headers, 'made-up-tool-77aa', {})).text();
    await waitFor(() => collector.spans().find((e) => e.span.traceId === traceId && e.span.name === 'tools/call get_weather'), 'the span');
    await waitFor(() => collector.spans().find((e) => e.span.name === 'tools/call' && collector.attr(e.span.attributes, 'mcp.method.name')), 'the unknown-tool span');
    const sent = collector.received.map((r) => r.body).join('\n');
    expect(sent).not.toContain('12.3456');
    expect(sent).not.toContain('65.4321');
    expect(sent).not.toContain('made-up-tool');
    expect(sent).not.toMatch(/Temperature|°C/); // the weather text the tool returned
  });

  it('spans still waiting in the batch are sent when the server is stopped', async () => {
    // A delay of a minute: nothing would be sent before the stop.
    const s = await withTracing({ OTEL_BSP_SCHEDULE_DELAY: '60000' });
    const { headers } = await openSession(s.url);
    const traceId = traceIdOfNewCall();
    await (await callTool(s.url, headers, 'add', { a: 1, b: 2 }, { traceparent: `00-${traceId}-${PARENT_SPAN_ID}-01` })).text();
    await sleep(200);
    expect(collector.spans().some((e) => e.span.traceId === traceId)).toBe(false);
    await s.stop(); // SIGTERM: the shutdown flushes the batch
    expect(collector.spans().some((e) => e.span.traceId === traceId && e.span.name === 'tools/call add')).toBe(true);
  });

  it('a call that finishes during the drain is in the batch sent at the stop (Stage 12.5)', async () => {
    stub.delayMs = 250; // two places: about 0.5 s
    try {
      // A delay of a minute: nothing is sent before the stop, so the span can only arrive from the final flush.
      const s = await withTracing({ OTEL_BSP_SCHEDULE_DELAY: '60000' });
      const { headers } = await openSession(s.url);
      const traceId = traceIdOfNewCall();
      const places = [
        { name: 'A', latitude: 1, longitude: 2 },
        { name: 'B', latitude: 3, longitude: 4 }
      ];
      const pending = callTool(s.url, headers, 'get_weather_batch', { locations: places }, { traceparent: `00-${traceId}-${PARENT_SPAN_ID}-01` });
      await sleep(120); // the call is under way

      s.signal('SIGTERM');

      // The call finishes (the drain waits for it)...
      const text = await (await pending).text();
      expect(text).toMatch(/"result":\{"content":\[/);
      expect((await s.exited).code).toBe(0);
      // ...and its span was ended before the flush, so the collector has it.
      expect(collector.spans().some((e) => e.span.traceId === traceId && e.span.name === 'tools/call get_weather_batch')).toBe(true);
    } finally {
      stub.delayMs = 0;
    }
  });

  it('a collector that is down does not break requests, warns (not on every batch), and does not hold the stop', async () => {
    const dead = await freePort(); // nothing listens here
    // A short export timeout, so a failed send is reported within the test (the default is 10 s).
    const s = await withTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${dead}`, OTEL_EXPORTER_OTLP_TIMEOUT: '500' });
    const { headers } = await openSession(s.url);
    for (let i = 0; i < 3; i++) {
      const res = await callTool(s.url, headers, 'add', { a: i, b: 1 });
      expect(res.status).toBe(200);
      await res.text();
      await sleep(120); // longer than the batch delay, so each call is a failed export
    }
    await waitFor(() => (s.logs().includes('tracing:') ? true : undefined), 'a tracing warning');
    const warnings = jsonLines(s.logs()).filter((l) => String(l.msg).startsWith('tracing:'));
    expect(warnings.length).toBe(1); // at most one a minute
    // One short line, not the exporter's JSON dump with a stack inside.
    expect(warnings[0].level).toBe('warn');
    expect(warnings[0].msg).not.toMatch(/"stack"|\n/);
    expect(warnings[0].msg.length).toBeLessThan(300);
    // It comes from the exporter's own timers, so it must not wear the ids of whichever request
    // started them (the failure was first seen in Docker, where it did).
    expect(warnings[0]).not.toHaveProperty('req');
    expect(warnings[0]).not.toHaveProperty('session');
    expect(warnings[0]).not.toHaveProperty('trace_id');
    expect(warnings[0]).not.toHaveProperty('span_id');
    const t0 = Date.now();
    await s.stop();
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('with no endpoint there is no tracing: no start-up line, no ids on any line, nothing sent', async () => {
    await sleep(200); // let any batch from the earlier servers arrive first
    const before = collector.received.length;
    // An empty value counts as not set (config.ts), and it overrides one in the developer's shell.
    const s = await start({ OTEL_EXPORTER_OTLP_ENDPOINT: '' });
    const { headers } = await openSession(s.url);
    await (await callTool(s.url, headers, 'add', { a: 2, b: 3 })).text();
    await sleep(300);
    const lines = jsonLines(s.logs());
    expect(s.logs()).not.toContain('tracing on');
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.some((l) => 'trace_id' in l || 'span_id' in l)).toBe(false);
    expect(collector.received.length).toBe(before);
  });
});
