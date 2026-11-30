// Stage 12.5: the two helpers behind graceful shutdown, with no MCP server in the way.
//   1. createDrain: counting requests, and waiting until there are none;
//   2. closeConnections: closing the sockets that are left after the listener has stopped,
//      against a plain node:http server (and an HTTP/2 one, which has fewer methods).
import { createServer as createHttp2Server } from 'node:http2';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ServerType } from '@hono/node-server';
import { describe, expect, it } from 'vitest';
import { closeConnections, createDrain } from '../src/drain.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('createDrain (Stage 12.5)', () => {
  it('counts requests as they enter and leave', () => {
    const drain = createDrain();
    expect(drain.count()).toBe(0);
    const a = drain.enter();
    const b = drain.enter();
    expect(drain.count()).toBe(2);
    a();
    expect(drain.count()).toBe(1);
    b();
    expect(drain.count()).toBe(0);
  });

  it('counts a request once even if it is left twice (a response that ends and is then cancelled)', () => {
    const drain = createDrain();
    const a = drain.enter();
    const b = drain.enter();
    a();
    a();
    a();
    expect(drain.count()).toBe(1); // b is still running: the extra calls to a() took nothing from it
    b();
    expect(drain.count()).toBe(0);
  });

  it('is idle at once when nothing is in flight', async () => {
    expect(await createDrain().waitIdle(10_000)).toBe(true);
  });

  it('waits for the last request to leave, then says true', async () => {
    const drain = createDrain();
    const a = drain.enter();
    const b = drain.enter();
    let result: boolean | undefined;
    const waiting = drain.waitIdle(5000).then((r) => (result = r));
    a();
    await sleep(20);
    expect(result).toBeUndefined(); // b is still running
    b();
    await waiting;
    expect(result).toBe(true);
  });

  it('says false when the time runs out with a request still running', async () => {
    const drain = createDrain();
    drain.enter();
    const started = Date.now();
    expect(await drain.waitIdle(60)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(drain.count()).toBe(1);
  });

  it('wakes every waiter, and forgets a waiter whose time ran out', async () => {
    const drain = createDrain();
    const leave = drain.enter();
    const one = drain.waitIdle(5000);
    const two = drain.waitIdle(5000);
    const gone = drain.waitIdle(20); // times out before the request leaves
    expect(await gone).toBe(false);
    leave();
    expect(await Promise.all([one, two])).toEqual([true, true]);
  });

  it('can be used again after it has gone idle', async () => {
    const drain = createDrain();
    drain.enter()();
    const leave = drain.enter();
    expect(await drain.waitIdle(10)).toBe(false);
    leave();
    expect(await drain.waitIdle(10)).toBe(true);
  });
});

describe('closeConnections (Stage 12.5)', () => {
  const listen = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { server, port: (server.address() as AddressInfo).port };
  };
  const closed = (server: http.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

  it('closes a connection that was busy when the listener stopped and is idle now', async () => {
    // A response that is still being written when close() runs. Afterwards its socket stays
    // open for the client's next request (keep-alive), for up to the server's keep-alive
    // timeout. Waiting for it would hold the shutdown, so closeConnections ends it.
    const { server, port } = await listen((_req, res) => {
      res.writeHead(200);
      setTimeout(() => res.end('done'), 250);
    });
    const agent = new http.Agent({ keepAlive: true });
    try {
      const answered = new Promise<string>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, agent }, (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve(body));
        }).on('error', reject);
      });
      await sleep(80); // the request is now in flight
      const listenerClosed = closed(server);

      const started = Date.now();
      const clean = await closeConnections(server, listenerClosed, 3000);

      expect(await answered).toBe('done'); // the call was not cut: its response was finished first
      expect(clean).toBe(true);
      // Well under the keep-alive timeout (5 s default) and under the 3 s budget.
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      agent.destroy();
    }
  });

  it('cuts what is still open when the budget runs out, and says so', async () => {
    const { server, port } = await listen((_req, res) => {
      res.writeHead(200);
      res.write('start'); // never ends
    });
    const client = http.get({ host: '127.0.0.1', port });
    const cutOff = new Promise<void>((resolve) => {
      client.on('response', (res) => {
        res.on('data', () => {});
        res.on('error', () => resolve());
        res.on('close', () => resolve());
      });
      client.on('error', () => resolve());
    });
    await sleep(80);
    const listenerClosed = closed(server);

    expect(await closeConnections(server, listenerClosed, 120)).toBe(false);
    await cutOff; // the hanging response was ended by closeAllConnections
    await listenerClosed;
  });

  it('does not throw for an HTTP/2 server, which has no closeIdleConnections or closeAllConnections', async () => {
    const server = createHttp2Server() as unknown as ServerType;
    expect((server as unknown as { closeAllConnections?: unknown }).closeAllConnections).toBeUndefined();
    expect(await closeConnections(server, Promise.resolve(), 100)).toBe(true);
    expect(await closeConnections(server, new Promise<void>(() => {}), 60)).toBe(false);
  });
});
