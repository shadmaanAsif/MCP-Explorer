// Stage 12.5: the two small pieces graceful shutdown is built from.
//
//   createDrain()       counts the requests being answered, and can wait until there are none.
//   closeConnections()  closes the sockets that are left once the server has stopped listening.
//
// They live here, with no server and no Redis in them, so they can be tested on their own.
// http.ts wires them to the signal handlers.
import type { ServerType } from '@hono/node-server';

export type Drain = {
  /**
   * Counts one request. Call the returned function once, when its response is over. Calling
   * it again does nothing, so a response that ends and is then cancelled counts once.
   */
  enter(): () => void;
  /** How many requests are being answered right now. */
  count(): number;
  /** Resolves `true` as soon as nothing is in flight (at once if that is already so), or `false` after `ms`. */
  waitIdle(ms: number): Promise<boolean>;
};

export function createDrain(): Drain {
  let count = 0;
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const resolve of [...waiters]) resolve();
  };
  return {
    enter() {
      count++;
      let over = false;
      return () => {
        if (over) return;
        over = true;
        count--;
        if (count === 0) wake();
      };
    },
    count: () => count,
    waitIdle(ms) {
      if (count === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(done);
          resolve(false);
        }, ms);
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve(true);
        };
        waiters.add(done);
      });
    }
  };
}

/**
 * `serve()` returns `Server | Http2Server | Http2SecureServer`, and only the first has the two
 * methods that close connections. This server is plain HTTP/1.1, but the type does not say so,
 * so the methods are looked for instead of assumed.
 */
type Closing = { closeIdleConnections?: () => void; closeAllConnections?: () => void };

/**
 * Call this after `server.close()` has stopped the listener and after the last call is over.
 * `closed` is the promise that `server.close(callback)` resolves once every connection has ended.
 *
 * A connection whose response is finished stays open for the client's next request (keep-alive),
 * for up to the server's keep-alive timeout, so waiting for it would hold the shutdown. Closing the
 * idle ones, again and again, lets each response finish being written before its socket goes.
 * Whatever is still open after `budgetMs` is cut. Resolves `true` when nothing had to be cut.
 */
export async function closeConnections(server: ServerType, closed: Promise<void>, budgetMs: number): Promise<boolean> {
  const closing = server as Closing;
  const idle = () => closing.closeIdleConnections?.();
  idle();
  const timer = setInterval(idle, 50);
  let ended = false;
  let budget: NodeJS.Timeout | undefined;
  try {
    ended = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolve) => {
        budget = setTimeout(() => resolve(false), budgetMs);
      })
    ]);
  } finally {
    clearInterval(timer);
    clearTimeout(budget);
  }
  if (!ended) closing.closeAllConnections?.();
  return ended;
}
