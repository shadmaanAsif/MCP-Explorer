// Stage 12.5: graceful shutdown, against the real compiled server.
//
// A call is made slow by holding back the weather stub's answers (stub.delayMs), then the
// server gets a signal while the call is running. The tests show that:
//   1. the call finishes, and the process then exits 0;
//   2. /readyz says "shutting down" while it drains, /healthz stays 200, new connections are
//      refused, and a request on a connection that was already open gets 503 + Connection: close;
//   3. a call that outlasts SHUTDOWN_GRACE_MS is cut and the exit code is 1;
//   4. a standing GET stream does not hold the drain, and an idle server leaves at once;
//   5. a second signal exits 1 immediately, and SHUTDOWN_GRACE_MS=0 does not wait.
import http from 'node:http';
import net from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { freePort, startHttpServer, type HttpServer } from './helpers/http-server.js';
import { startWeatherStub, type WeatherStub } from './helpers/stub-weather.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const T = 30_000; // a test may take a few seconds on a busy machine

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

const rpc = (url: string, headers: Record<string, string>, body: unknown) =>
  fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });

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

/**
 * The body of a get_weather_batch call for `n` places named P0, P1, ... with a progress token.
 * Two calls in one session need different ids: the transport keys each stream by request id.
 */
const batchBody = (n: number, id = 7) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: {
    name: 'get_weather_batch',
    arguments: { locations: Array.from({ length: n }, (_, i) => ({ name: `P${i}`, latitude: 10 + i, longitude: 20 + i })) },
    _meta: { progressToken: 'p1' }
  }
});

/** A call whose answer is read bit by bit, so a test can act when a given part has arrived. */
async function startBatch(url: string, headers: Record<string, string>, places: number, id = 7) {
  const res = await rpc(url, headers, batchBody(places, id));
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const state = { text: '' };
  const read = (ms: number) =>
    Promise.race([reader.read(), sleep(ms).then(() => 'timeout' as const)]);
  return {
    state,
    /** Reads until `needle` has arrived. */
    async until(needle: string, ms = 10_000) {
      const deadline = Date.now() + ms;
      while (!state.text.includes(needle)) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`never saw ${needle}; got:\n${state.text}`);
        const r = await read(left);
        if (r === 'timeout') throw new Error(`never saw ${needle}; got:\n${state.text}`);
        if (r.done) throw new Error(`the answer ended before ${needle}; got:\n${state.text}`);
        state.text += decoder.decode(r.value, { stream: true });
      }
    },
    /** Reads to the end. 'ended' when the stream closed normally, 'cut' when the connection broke. */
    async toEnd(ms = 15_000): Promise<'ended' | 'cut'> {
      const deadline = Date.now() + ms;
      try {
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) throw new Error(`the answer never ended; got:\n${state.text}`);
          const r = await read(left);
          if (r === 'timeout') throw new Error(`the answer never ended; got:\n${state.text}`);
          if (r.done) return 'ended';
          state.text += decoder.decode(r.value, { stream: true });
        }
      } catch (error) {
        if (String(error).includes('never ended')) throw error;
        return 'cut';
      }
    }
  };
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`never saw ${what}`);
}

const ready = async (admin: string) => {
  const res = await fetch(`${admin}/readyz`);
  return { status: res.status, body: await res.json() };
};

describe('graceful shutdown on a real server (Stage 12.5)', () => {
  let stub: WeatherStub;
  const servers: HttpServer[] = [];

  /** Starts a server with the admin port on, and waits until that listener is up too. */
  async function start(env: Record<string, string> = {}) {
    const adminPort = await freePort();
    const s = await startHttpServer({
      OPEN_METEO_URL: stub.url,
      WEATHER_FETCH_TIMEOUT_MS: '30000',
      ADMIN_PORT: String(adminPort),
      ...env
    });
    servers.push(s);
    await waitFor(() => s.logs().includes('admin endpoints on'), 'the admin listener');
    return { s, admin: `http://127.0.0.1:${adminPort}` };
  }

  beforeAll(async () => {
    stub = await startWeatherStub();
  });
  beforeEach(() => {
    stub.delayMs = 0;
  });
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.stop()));
    await stub.close();
  });

  it('lets a call that is running finish, and then exits 0', async () => {
    stub.delayMs = 250; // three places: about 0.75 s
    const { s } = await start();
    const { headers } = await openSession(s.url);
    const call = await startBatch(s.url, headers, 3);
    await call.until('P0 done'); // the call is under way

    s.signal('SIGTERM');

    expect(await call.toEnd()).toBe('ended');
    // Every progress message and the result arrived: the call was not cut.
    expect(call.state.text).toContain('P1 done');
    expect(call.state.text).toContain('P2 done');
    expect(call.state.text).toMatch(/"result":\{"content":\[/);
    const { code, signal } = await s.exited;
    expect([code, signal]).toEqual([0, null]);
    expect(s.logs()).toMatch(/shutdown: SIGTERM, waiting up to 8000ms for 1 request\(s\) in flight/);
    expect(s.logs()).toMatch(/shutdown: all requests finished after \d+ms/);
    expect(s.logs()).toMatch(/shutdown: done after \d+ms instance=/);
    expect(s.logs()).not.toContain('cut');
  }, T);

  it('says "shutting down" on /readyz while it drains, keeps /healthz at 200, and refuses new connections', async () => {
    stub.delayMs = 400; // three places: about 1.2 s
    const { s, admin } = await start();
    const { headers } = await openSession(s.url);
    expect(await ready(admin)).toEqual({ status: 200, body: { status: 'ready' } });
    const call = await startBatch(s.url, headers, 3);
    await call.until('P0 done');

    s.signal('SIGTERM');

    // Readiness flips while the call is still running.
    let seen: Awaited<ReturnType<typeof ready>> | undefined;
    await waitFor(async () => {
      seen = await ready(admin);
      return seen.status === 503;
    }, '/readyz turning 503');
    expect(seen).toEqual({ status: 503, body: { status: 'not ready', reason: 'shutting down' } });
    // Liveness does not flip: failing it would get a healthy, draining process killed.
    expect((await fetch(`${admin}/healthz`)).status).toBe(200);
    expect(call.state.text).not.toContain('"result"'); // the call has not finished yet

    // The listener is closed: a new connection to the MCP port is refused.
    const port = Number(new URL(s.url).port);
    const outcome = await new Promise<string>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve('connected');
      });
      socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    });
    expect(outcome).toBe('ECONNREFUSED');

    // And the call that was running still finishes.
    expect(await call.toEnd()).toBe('ended');
    expect(call.state.text).toMatch(/"result":\{"content":\[/);
    expect((await s.exited).code).toBe(0);
  }, T);

  it('refuses a request that arrives on a connection that was already open: 503 and Connection: close', async () => {
    stub.delayMs = 300;
    const { s } = await start();
    const { headers } = await openSession(s.url);
    const url = new URL(s.url);
    // One long call on its own connection keeps the drain going...
    const long = await startBatch(s.url, headers, 5, 7); // about 1.5 s
    await long.until('P0 done');

    // ...while a shorter one runs on a keep-alive connection that we then reuse.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const post = (body: unknown, onText?: (text: string) => void) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; reused: boolean }>((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request(
          {
            host: url.hostname,
            port: url.port,
            path: url.pathname,
            method: 'POST',
            agent,
            headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) }
          },
          (res) => {
            let text = '';
            res.on('data', (d) => {
              text += d;
              onText?.(text);
            });
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, text, reused: req.reusedSocket })
            );
          }
        );
        req.on('error', reject);
        req.end(payload);
      });

    try {
      let firstProgress!: () => void;
      const midway = new Promise<void>((r) => (firstProgress = r));
      // About 0.6 s: its first progress comes at about 0.3 s, and the signal is sent then.
      const shorter = post(batchBody(2, 8), (text) => {
        if (text.includes('P0 done')) firstProgress();
      });
      await midway;
      s.signal('SIGTERM');
      const first = await shorter; // finished during the drain: the long call is still running
      expect(first.status).toBe(200);
      expect(first.text).toMatch(/"result":\{"content":\[/);

      // The same socket, now idle but open, carries a new request. The server starts no new work.
      const refused = await post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'add', arguments: { a: 1, b: 2 } } });
      expect(refused.reused).toBe(true); // it really was an open connection, not a new one
      expect(refused.status).toBe(503);
      expect(refused.headers.connection).toBe('close');
      expect(refused.headers['retry-after']).toBe('1');
      expect(JSON.parse(refused.text).error.message).toMatch(/shutting down/);
    } finally {
      agent.destroy();
    }

    expect(await long.toEnd()).toBe('ended'); // the long call was not hurt by any of it
    expect(long.state.text).toMatch(/"result":\{"content":\[/);
    expect((await s.exited).code).toBe(0);
  }, T);

  it('cuts a call that outlasts the grace period, and exits 1', async () => {
    stub.delayMs = 600; // three places: about 1.8 s, longer than the 300 ms of grace
    const { s } = await start({ SHUTDOWN_GRACE_MS: '300' });
    const { headers } = await openSession(s.url);
    const call = await startBatch(s.url, headers, 3);
    await sleep(150);

    s.signal('SIGTERM');

    const { code } = await s.exited;
    expect(code).toBe(1);
    expect(s.logs()).toMatch(/shutdown: SIGTERM, waiting up to 300ms for 1 request\(s\) in flight/);
    expect(s.logs()).toMatch(/shutdown: 300ms is up, cutting 1 request\(s\) still running/);
    expect(s.logs()).toMatch(/shutdown: done after \d+ms, 1 request\(s\) cut instance=/);
    await call.toEnd(); // ends one way or the other, and the result never came
    expect(call.state.text).not.toContain('"result"');
  }, T);

  it('does not wait for a standing GET stream, and ends it', async () => {
    const { s } = await start();
    const { headers } = await openSession(s.url);
    const stream = await fetch(s.url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': headers['Mcp-Session-Id'], 'Mcp-Protocol-Version': LATEST_PROTOCOL_VERSION }
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const ended = reader.read().then(
      (r) => (r.done ? 'ended' : 'data'),
      () => 'cut'
    );
    await sleep(100);

    const t0 = Date.now();
    s.signal('SIGTERM');

    expect((await s.exited).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(6000); // the grace period is 8 s: nothing waited for it
    expect(s.logs()).toContain('shutdown: SIGTERM, no requests in flight');
    // The stream was ended by the server, not left hanging.
    expect(await Promise.race([ended, sleep(3000).then(() => 'still open')])).not.toBe('still open');
  }, T);

  it('leaves at once when idle: it does not sit out the grace period', async () => {
    const { s } = await start();
    const t0 = Date.now();
    s.signal('SIGTERM');
    const { code } = await s.exited;
    expect(code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(s.logs()).toContain('shutdown: SIGTERM, no requests in flight');
    expect(s.logs()).toMatch(/shutdown: done after \d+ms instance=/);
  }, T);

  it('exits 1 at once on a second signal', async () => {
    stub.delayMs = 1000; // a three-place call would take 3 s
    const { s } = await start();
    const { headers } = await openSession(s.url);
    const call = await startBatch(s.url, headers, 3);
    await sleep(150);

    s.signal('SIGTERM');
    await waitFor(() => s.logs().includes('waiting up to'), 'the drain to start');
    const t0 = Date.now();
    s.signal('SIGTERM');

    const { code } = await s.exited;
    expect(code).toBe(1);
    expect(Date.now() - t0).toBeLessThan(2500); // not the 3 s the call still needed
    expect(s.logs()).toContain('shutdown: SIGTERM again, exiting now');
    await call.toEnd();
    expect(call.state.text).not.toContain('"result"');
  }, T);

  it('does not wait at all with SHUTDOWN_GRACE_MS=0: a running call is cut and the exit code is 1', async () => {
    stub.delayMs = 500;
    const { s } = await start({ SHUTDOWN_GRACE_MS: '0' });
    const { headers } = await openSession(s.url);
    const call = await startBatch(s.url, headers, 3);
    await sleep(150);

    s.signal('SIGTERM');

    expect((await s.exited).code).toBe(1);
    expect(s.logs()).toMatch(/waiting up to 0ms for 1 request\(s\) in flight/);
    expect(s.logs()).toMatch(/cutting 1 request\(s\) still running/);
    await call.toEnd();
    expect(call.state.text).not.toContain('"result"');
  }, T);

  it('drains on SIGINT as well (Ctrl+C)', async () => {
    stub.delayMs = 250;
    const { s } = await start();
    const { headers } = await openSession(s.url);
    const call = await startBatch(s.url, headers, 2);
    await call.until('P0 done');

    s.signal('SIGINT');

    expect(await call.toEnd()).toBe('ended');
    expect(call.state.text).toMatch(/"result":\{"content":\[/);
    expect((await s.exited).code).toBe(0);
    expect(s.logs()).toContain('shutdown: SIGINT, waiting up to 8000ms for 1 request(s) in flight');
  }, T);
});
