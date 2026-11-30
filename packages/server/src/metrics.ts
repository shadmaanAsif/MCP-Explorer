// Stage 12.3: counters and timings, read by a scraper at GET /metrics on the admin
// port. Logs answer "what happened to this session"; metrics answer "how often, how
// fast, how many failed" across every session at once, and they cost the same however
// many requests there are.
//
// The one rule that matters here is CARDINALITY. Every distinct set of label values
// is its own time series that the scraper stores forever. A label built from client
// input (a session id, the token's `sub`, a tool name the caller made up) lets one
// caller create millions of series and take the metrics system down. So every label
// below comes from a small fixed set, and anything outside the set becomes `other`.
//
// Per instance: each process counts only what it handled. A total across instances
// is the scraper's job (summing them); we do not run one.
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';

/**
 * The tools this server registers. A caller can send any name in `tools/call`, so the
 * `tool` label only takes a name from this list. test/metrics.test.ts checks that
 * every tool the server lists is in it, so a new tool cannot silently become `other`.
 */
export const KNOWN_TOOLS = [
  'add',
  'divide',
  'get_weather',
  'get_weather_batch',
  'set_home_location',
  'get_home_weather',
  'get_diff',
  'read_file',
  'run_checks'
] as const;

const KNOWN_TOOL_SET = new Set<string>(KNOWN_TOOLS);
const KNOWN_METHODS = new Set(['GET', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PUT', 'PATCH']);

/** Why a request was turned away before a tool ran, keyed by the status code. */
const REFUSALS: Record<number, string> = {
  401: 'unauthorized',
  403: 'forbidden',
  413: 'too_large',
  429: 'rate_limited'
};

export const toolLabel = (name: string): string => (KNOWN_TOOL_SET.has(name) ? name : 'other');
export const methodLabel = (method: string): string => (KNOWN_METHODS.has(method) ? method : 'other');
export const statusClass = (status: number): string => `${Math.min(Math.max(Math.floor(status / 100), 1), 5)}xx`;

export type MetricsOptions = {
  /** Read at scrape time, so the gauge is always the real count. */
  activeSessions: () => number;
  /** Process and event-loop metrics from the library. Default true. */
  defaultMetrics?: boolean;
};

export function createMetrics(options: MetricsOptions) {
  // Its own registry, not the library's global one, so two servers in one test
  // process do not share counters and registering a name twice cannot throw.
  const registry = new Registry();
  const registers = [registry];

  if (options.defaultMetrics !== false) collectDefaultMetrics({ register: registry });

  const requests = new Counter({
    name: 'mcp_http_requests_total',
    help: 'HTTP requests handled on the MCP port, by method and status class.',
    labelNames: ['method', 'status_class'],
    registers
  });
  const requestSeconds = new Histogram({
    name: 'mcp_http_request_duration_seconds',
    help: 'Time until the response was ready (a stream counts to its first byte, not its end).',
    labelNames: ['method', 'status_class'],
    registers
  });
  const toolCalls = new Counter({
    name: 'mcp_tool_calls_total',
    help: 'Tool calls that reached a handler, by tool and outcome.',
    labelNames: ['tool', 'outcome'],
    registers
  });
  const toolSeconds = new Histogram({
    name: 'mcp_tool_call_duration_seconds',
    help: 'How long a tool call took, by tool.',
    labelNames: ['tool'],
    registers
  });
  new Gauge({
    name: 'mcp_sessions_active',
    help: 'Sessions with live objects in this process.',
    registers,
    collect() {
      this.set(options.activeSessions());
    }
  });
  const rebuilds = new Counter({
    name: 'mcp_session_rebuilds_total',
    help: 'Sessions rebuilt here from a record another instance (or an earlier run) saved.',
    registers
  });
  const storeUnavailable = new Counter({
    name: 'mcp_store_unavailable_total',
    help: 'Requests answered 503 because the session store could not be reached.',
    registers
  });
  const refusals = new Counter({
    name: 'mcp_refusals_total',
    help: 'Requests refused before any tool ran, by reason.',
    labelNames: ['reason'],
    registers
  });
  const streamEvents = new Counter({
    name: 'mcp_stream_events_total',
    help: 'Stream events saved for resuming, and events sent again on a reconnect.',
    labelNames: ['kind'],
    registers
  });

  // Small fixed sets start at 0, so a graph shows "none yet" instead of "no data" and
  // rate() works from the first event. The request series are not listed in advance.
  for (const reason of Object.values(REFUSALS)) refusals.inc({ reason }, 0);
  for (const kind of ['stored', 'replayed']) streamEvents.inc({ kind }, 0);
  for (const tool of [...KNOWN_TOOLS, 'other']) {
    for (const outcome of ['ok', 'error']) toolCalls.inc({ tool, outcome }, 0);
  }

  return {
    registry,
    /** The text a scraper reads. */
    render: (): Promise<string> => registry.metrics(),
    contentType: registry.contentType as string,

    /** One finished HTTP request on the MCP port. */
    request(method: string, status: number, seconds: number): void {
      const labels = { method: methodLabel(method), status_class: statusClass(status) };
      requests.inc(labels);
      requestSeconds.observe(labels, seconds);
      const reason = REFUSALS[status];
      if (reason) refusals.inc({ reason });
    },
    /** One tool call that reached its handler (from the audit wrapper). */
    toolCall(name: string, outcome: 'ok' | 'error', seconds: number): void {
      const tool = toolLabel(name);
      toolCalls.inc({ tool, outcome });
      toolSeconds.observe({ tool }, seconds);
    },
    sessionRebuilt: () => rebuilds.inc(),
    storeUnavailable: () => storeUnavailable.inc(),
    streamEvent: (kind: 'stored' | 'replayed') => streamEvents.inc({ kind })
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
