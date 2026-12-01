// Stage 12.4: traces. Logs say WHAT happened and metrics say HOW OFTEN; a trace says
// WHERE THE TIME WENT inside one request, as a tree of timed spans:
//
//   POST /mcp                      <- one span per HTTP request
//     tools/call get_weather_batch <- one span per tool call (what the caller cares about)
//
// Everything here is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set. With it unset,
// `startTracing` returns nothing, no SDK is created, and every function below is a
// plain call to the code it wraps: no spans, no allocations on the request path.
//
// Spans are made by hand, not by OpenTelemetry's auto-instrumentation. That patches
// modules as they load, which needs extra loader set-up for an ESM package like this
// one. Two spans are what the stage needs.
//
// The MCP span follows the OpenTelemetry MCP semantic conventions (pinned below). They
// are in "Development" status, so names may change in later releases.
import {
  context,
  diag,
  DiagLogLevel,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Link
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, SimpleSpanProcessor, TracerProvider, type SpanExporter } from '@opentelemetry/sdk-trace';
import { MCP_PATH } from './config.js';
import { log } from './log.js';
import { toolLabel } from './metrics.js';

// Conventions used, from open-telemetry/semantic-conventions-genai (model/mcp/spans.yaml and
// common.yaml, read 2026-11-29; the page on opentelemetry.io now only points there):
//   span type `mcp.server`, kind SERVER, name `{mcp.method.name} {target}`, where the target is
//   `gen_ai.tool.name` when there is one; attributes mcp.method.name (required),
//   gen_ai.tool.name, gen_ai.operation.name=execute_tool, mcp.session.id, jsonrpc.request.id,
//   error.type, rpc.status_code. The parent is the context in `params._meta` (SEP-414:
//   `traceparent`, unprefixed), and the ambient context is attached as a link.
// Deliberately NOT recorded: gen_ai.tool.call.arguments and gen_ai.tool.call.result (opt-in in
// the conventions and sensitive), the client address and the caller's `sub`.
const TRACER_NAME = 'mcp-workbench-server';

export type TracingOptions = {
  /** OTLP/HTTP address, e.g. `http://localhost:4318`. `/v1/traces` is added. */
  endpoint?: string;
  serviceName: string;
  /** Becomes `service.instance.id`, the same value the log lines carry as `instance`. */
  instance: string;
  /** How long finished spans wait before a batch is sent. */
  batchDelayMs?: number;
  /** For tests: send each finished span here at once, instead of batching to OTLP. */
  exporter?: SpanExporter;
};

export type Tracing = {
  forceFlush(): Promise<void>;
  /** Sends what is left (within `budgetMs`), then removes the global hooks. */
  shutdown(budgetMs?: number): Promise<void>;
};

let enabled = false;

/** The OTLP spec adds the signal path to the base address. */
export const tracesUrl = (endpoint: string): string => `${endpoint.replace(/\/+$/, '')}/v1/traces`;

// The exporter reports a failed send through OpenTelemetry's own diagnostics channel,
// which is silent until a logger is attached. A collector that is down would otherwise
// lose spans without a word. One warning a minute is enough to notice it.
const WARN_EVERY_MS = 60_000;
let lastWarning = 0;

// OpenTelemetry hands an error over as JSON text with the stack inside. One line with the
// error's own message is what an operator needs.
function shortMessage(message: string): string {
  try {
    const parsed: unknown = JSON.parse(message);
    const text = (parsed as { message?: unknown } | null)?.message;
    if (typeof text === 'string') return text;
  } catch {
    // not JSON: use the text as it is
  }
  return message.split('\n')[0].slice(0, 300);
}

function attachDiagnostics() {
  const warn = (message: string) => {
    const now = Date.now();
    if (now - lastWarning < WARN_EVERY_MS) return;
    lastWarning = now;
    // `detached`: this runs from the exporter's own timers and sockets, which inherited the
    // context of whatever request started them. Its ids would point at the wrong request.
    log.warn(`tracing: ${shortMessage(message)}`, { detached: true });
  };
  diag.setLogger(
    {
      error: warn,
      warn,
      info: () => {},
      debug: () => {},
      verbose: () => {}
    },
    { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true }
  );
}

/**
 * Starts the OpenTelemetry SDK. Returns nothing when neither an endpoint nor a test
 * exporter is given: that is the "tracing off" case, and the global API stays a no-op.
 */
export function startTracing(options: TracingOptions): Tracing | undefined {
  if (!options.endpoint && !options.exporter) return undefined;

  // This version of the SDK takes one options object, with the exporter inside it.
  const processor = options.exporter
    ? new SimpleSpanProcessor({ exporter: options.exporter })
    : new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: tracesUrl(options.endpoint as string) }),
        scheduledDelayMillis: options.batchDelayMs
      });
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      'service.name': options.serviceName,
      'service.instance.id': options.instance
    }),
    spanProcessors: [processor]
  });

  // Three global hooks. The context manager is what keeps "the active span" across awaits
  // (it is built on AsyncLocalStorage, like our request context). The propagator reads and
  // writes `traceparent`. The provider makes the real tracer.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  attachDiagnostics();
  enabled = true;

  return {
    forceFlush: () => provider.forceFlush(),
    async shutdown(budgetMs = 3000) {
      enabled = false;
      let timer: NodeJS.Timeout | undefined;
      // A collector that is down must not hold the process open: give the flush a budget.
      await Promise.race([
        provider.shutdown().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budgetMs);
          timer.unref();
        })
      ]);
      clearTimeout(timer);
      trace.disable();
      context.disable();
      propagation.disable();
      diag.disable();
    }
  };
}

export const tracingEnabled = (): boolean => enabled;

// ---- the HTTP request span -------------------------------------------------

const HTTP_METHODS = new Set(['GET', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PUT', 'PATCH', 'CONNECT', 'TRACE']);

export type RequestInfo = { method: string; path: string; headers: Headers };

/**
 * Runs `fn` inside a SERVER span for one HTTP request. `fn` gets a function to call with
 * the response status once it is known. The parent comes from the request's `traceparent`
 * header, so a caller that sends one gets its trace continued.
 *
 * The span ends when the response is created. A streamed answer keeps running after
 * that; the tool span below covers that time.
 */
export async function traceRequest<T>(info: RequestInfo, fn: (done: (status: number) => void) => Promise<T>): Promise<T> {
  if (!enabled) return fn(() => {});

  // A caller can send any method or path, so the span name uses only values we know
  // (the same rule as the metric labels). An unknown method is `_OTHER` and an unknown path
  // is left out of the name.
  const method = HTTP_METHODS.has(info.method) ? info.method : '_OTHER';
  const route = info.path === MCP_PATH ? MCP_PATH : undefined;
  const name = `${method === '_OTHER' ? 'HTTP' : method}${route ? ` ${route}` : ''}`;
  const parent = propagation.extract(ROOT_CONTEXT, Object.fromEntries(info.headers));
  const span = trace.getTracer(TRACER_NAME).startSpan(
    name,
    { kind: SpanKind.SERVER, attributes: { 'http.request.method': method, ...(route ? { 'http.route': route } : {}) } },
    parent
  );
  try {
    return await context.with(trace.setSpan(parent, span), () =>
      fn((status) => {
        span.setAttribute('http.response.status_code', status);
        // For a server, only 5xx is the server's own failure. A 401 or 404 is the caller's.
        if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      })
    );
  } catch (error) {
    // The message is left out: an error text can carry what the caller sent.
    span.setAttribute('error.type', error instanceof Error ? error.name : 'Error');
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}

// ---- the tool-call span ----------------------------------------------------

type ToolCallRequest = { params?: { name?: unknown; _meta?: unknown } };
type ToolCallExtra = { sessionId?: string; requestId?: string | number };

// JSON-RPC errors that mean "the caller asked for something we cannot serve", which the
// conventions say are NOT errors of the server: parse error, invalid request, method not
// found, invalid params (also an unknown tool) and resource not found.
const CALLER_FAULT_CODES = new Set([-32700, -32600, -32601, -32602, -32002]);

/**
 * Runs one `tools/call` inside an MCP server span.
 *
 *  - The parent is the trace in `params._meta.traceparent` when there is a valid one (the
 *    MCP client's trace), and otherwise the HTTP request span that is active now. When the
 *    client's trace is the parent, the HTTP request span is attached as a link, because
 *    the two contexts are independent (one HTTP request can carry several MCP calls).
 *  - The name uses the tool name only when it is one of ours. A client can send any name,
 *    and an unbounded span name is a problem for the trace backend, as an unbounded label
 *    is for metrics.
 */
export async function traceToolCall<T>(request: ToolCallRequest, extra: ToolCallExtra | undefined, run: () => Promise<T>): Promise<T> {
  if (!enabled) return run();

  const requested = typeof request.params?.name === 'string' ? request.params.name : undefined;
  const tool = requested !== undefined && toolLabel(requested) !== 'other' ? requested : undefined;

  const meta = request.params?._meta;
  // `extract` returns the context it was given when the header is missing or malformed.
  const fromMeta =
    typeof meta === 'object' && meta !== null && typeof (meta as { traceparent?: unknown }).traceparent === 'string'
      ? propagation.extract(ROOT_CONTEXT, meta)
      : undefined;
  const remote = fromMeta ? trace.getSpanContext(fromMeta) : undefined;
  const ambient = trace.getSpanContext(context.active());
  const parent = remote ? (fromMeta as NonNullable<typeof fromMeta>) : context.active();
  const links: Link[] = remote && ambient ? [{ context: ambient }] : [];

  const span = trace.getTracer(TRACER_NAME).startSpan(
    tool ? `tools/call ${tool}` : 'tools/call',
    {
      kind: SpanKind.SERVER,
      links,
      attributes: {
        'mcp.method.name': 'tools/call',
        'gen_ai.operation.name': 'execute_tool',
        ...(tool ? { 'gen_ai.tool.name': tool } : {}),
        ...(extra?.sessionId ? { 'mcp.session.id': extra.sessionId } : {}),
        ...(extra?.requestId !== undefined ? { 'jsonrpc.request.id': String(extra.requestId) } : {})
      }
    },
    parent
  );

  try {
    const result = await context.with(trace.setSpan(parent, span), run);
    if ((result as { isError?: boolean } | undefined)?.isError) {
      // The call worked as a JSON-RPC exchange but the tool reported a failure.
      span.setAttribute('error.type', 'tool_error');
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    return result;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'number') {
      span.setAttribute('rpc.status_code', String(code));
      if (!CALLER_FAULT_CODES.has(code)) {
        span.setAttribute('error.type', String(code));
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
    } else {
      span.setAttribute('error.type', error instanceof Error ? error.name : 'Error');
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    throw error;
  } finally {
    span.end();
  }
}
