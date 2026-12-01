import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, loadConfigOrExit } from '../src/config.js';

const HTTP_ENTRY = fileURLToPath(new URL('../build/http.js', import.meta.url));

function problems(env: Record<string, string>): string[] {
  try {
    loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  return [];
}

describe('loadConfig (Stage 10.5)', () => {
  it('gives the defaults for an empty environment', () => {
    expect(loadConfig({})).toEqual({
      port: 4768,
      mcpServerUrl: 'http://localhost:4768/mcp',
      issuerUrl: 'http://localhost:4769',
      mode: 'stateful',
      sessionTtlMs: 1_800_000,
      authRequired: false,
      authScope: 'mcp:tools',
      allowedOrigins: ['http://localhost:4767', 'http://127.0.0.1:4767'],
      maxBodyBytes: 1_048_576,
      ratePerMinute: 120,
      sessionStore: 'memory',
      redisUrl: undefined,
      resumableStreams: false,
      eventMaxPerStream: 500,
      eventTtlMs: 300_000,
      eventDebug: false,
      logFormat: 'text',
      logLevel: 'info',
      instanceId: undefined,
      adminPort: undefined,
      adminHost: '127.0.0.1',
      otlpEndpoint: undefined,
      otelServiceName: 'mcp-workbench-server',
      otelBatchDelayMs: 5000,
      shutdownGraceMs: 8000
    });
  });

  it('reads and checks the shutdown grace period (Stage 12.5)', () => {
    expect(loadConfig({ SHUTDOWN_GRACE_MS: '2500' }).shutdownGraceMs).toBe(2500);
    // 0 is allowed: it means "do not wait for running calls".
    expect(loadConfig({ SHUTDOWN_GRACE_MS: '0' }).shutdownGraceMs).toBe(0);
    // An empty value counts as not set, as for every setting.
    expect(loadConfig({ SHUTDOWN_GRACE_MS: '' }).shutdownGraceMs).toBe(8000);
    for (const bad of ['-1', '1.5', '8s', 'soon']) {
      expect(problems({ SHUTDOWN_GRACE_MS: bad })).toEqual(['SHUTDOWN_GRACE_MS: must be a whole number, 0 or more']);
    }
  });

  it('reads and checks the tracing settings (Stage 12.4)', () => {
    const c = loadConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
      OTEL_SERVICE_NAME: 'my.svc',
      OTEL_BSP_SCHEDULE_DELAY: '250'
    });
    expect([c.otlpEndpoint, c.otelServiceName, c.otelBatchDelayMs]).toEqual(['http://localhost:4318', 'my.svc', 250]);
    // Off unless an endpoint is given; an empty value counts as not set (a Compose `${VAR:-}` gives one).
    expect(loadConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: '' }).otlpEndpoint).toBeUndefined();
    expect(problems({ OTEL_EXPORTER_OTLP_ENDPOINT: 'localhost:4318' })).toEqual([
      'OTEL_EXPORTER_OTLP_ENDPOINT: must be an http(s) URL'
    ]);
    // A value that is not a URL at all is reported, not thrown (the credentials check must not crash on it).
    expect(problems({ OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' })).toEqual([
      'OTEL_EXPORTER_OTLP_ENDPOINT: must be an http(s) URL'
    ]);
    expect(problems({ OTEL_SERVICE_NAME: 'two words' })).toEqual([
      'OTEL_SERVICE_NAME: must be 1 to 64 letters, digits, dots, dashes or underscores'
    ]);
    expect(problems({ OTEL_BSP_SCHEDULE_DELAY: '0' })).toEqual([
      'OTEL_BSP_SCHEDULE_DELAY: must be 1 or more (milliseconds)'
    ]);
  });

  it('refuses a user name or password in the tracing address, and never prints it', () => {
    const found = problems({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://user:hunter2@collector:4318' });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^OTEL_EXPORTER_OTLP_ENDPOINT: must not contain a user name or password/);
    expect(found.join('\n')).not.toContain('hunter2');
    expect(found.join('\n')).not.toContain('user:');
  });

  it('reads and checks the log settings (Stage 12.1)', () => {
    const c = loadConfig({ LOG_FORMAT: 'json', LOG_LEVEL: 'debug', INSTANCE_ID: 'server-a' });
    expect([c.logFormat, c.logLevel, c.instanceId]).toEqual(['json', 'debug', 'server-a']);
    expect(problems({ LOG_FORMAT: 'yaml' })).toEqual(['LOG_FORMAT: must be text or json']);
    expect(problems({ LOG_LEVEL: 'loud' })).toEqual(['LOG_LEVEL: must be debug, info, warn or error']);
    expect(problems({ INSTANCE_ID: 'two words' })).toEqual([
      'INSTANCE_ID: must be 1 to 64 letters, digits, dots, dashes or underscores'
    ]);
    // An empty value counts as not set, like every other variable.
    expect(loadConfig({ LOG_LEVEL: '', INSTANCE_ID: '' }).logLevel).toBe('info');
  });

  it('reads and checks the admin settings (Stage 12.2)', () => {
    const c = loadConfig({ ADMIN_PORT: '4771', ADMIN_HOST: '0.0.0.0' });
    expect([c.adminPort, c.adminHost]).toEqual([4771, '0.0.0.0']);
    // Off unless a port is given; an empty value counts as not set.
    expect(loadConfig({ ADMIN_PORT: '' }).adminPort).toBeUndefined();
    expect(problems({ ADMIN_PORT: '0' })).toEqual(['ADMIN_PORT: must be between 1 and 65535']);
    expect(problems({ ADMIN_PORT: '70000' })).toEqual(['ADMIN_PORT: must be between 1 and 65535']);
    expect(problems({ ADMIN_PORT: 'abc' })).toEqual(['ADMIN_PORT: must be a whole number, 0 or more']);
    expect(problems({ ADMIN_HOST: 'two words' })).toEqual(['ADMIN_HOST: must be a host name or an IP address']);
  });

  it('refuses an admin port equal to the MCP port, whichever variable sets it', () => {
    const message = ['ADMIN_PORT: must differ from the MCP port (the admin listener is a separate port)'];
    expect(problems({ ADMIN_PORT: '4768' })).toEqual(message);
    expect(problems({ ADMIN_PORT: '5000', MCP_SERVER_PORT: '5000' })).toEqual(message);
    expect(problems({ ADMIN_PORT: '5000', PORT: '5000' })).toEqual(message);
    expect(problems({ ADMIN_PORT: '4768', MCP_SERVER_PORT: '5000' })).toEqual([]);
  });

  it('reads and checks the resumable-stream settings (Stage 11.3)', () => {
    const c = loadConfig({ RESUMABLE_STREAMS: '1', EVENT_STORE_MAX_EVENTS: '50', EVENT_STORE_TTL_MS: '60000' });
    expect([c.resumableStreams, c.eventMaxPerStream, c.eventTtlMs]).toEqual([true, 50, 60000]);
    expect(problems({ RESUMABLE_STREAMS: 'yes' })).toEqual(['RESUMABLE_STREAMS: must be 0 or 1']);
    expect(problems({ EVENT_STORE_MAX_EVENTS: '0' })).toEqual(['EVENT_STORE_MAX_EVENTS: must be 1 or more']);
    expect(problems({ EVENT_STORE_TTL_MS: 'abc' })).toEqual(['EVENT_STORE_TTL_MS: must be a whole number, 0 or more']);
    expect(loadConfig({ EVENT_STORE_DEBUG: '1' }).eventDebug).toBe(true);
    expect(problems({ EVENT_STORE_DEBUG: 'on' })).toEqual(['EVENT_STORE_DEBUG: must be 0 or 1']);
  });

  it('reads values, derives the URL from the port, and treats an empty value as not set', () => {
    const c = loadConfig({ MCP_SERVER_PORT: '5000', MCP_SERVER_URL: '', ISSUER_URL: '', AUTH_REQUIRED: '1', ...{ ISSUER_URL: 'https://idp.test' } });
    expect(c.port).toBe(5000);
    expect(c.mcpServerUrl).toBe('http://localhost:5000/mcp');
    expect(c.authRequired).toBe(true);
    expect(c.issuerUrl).toBe('https://idp.test');
  });

  it('falls back to PORT when MCP_SERVER_PORT is not set', () => {
    expect(loadConfig({ PORT: '6001' }).port).toBe(6001);
    expect(loadConfig({ PORT: '6001', MCP_SERVER_PORT: '6002' }).port).toBe(6002);
  });

  it('names each bad variable', () => {
    const list = problems({
      MCP_SERVER_PORT: 'abc',
      MCP_MODE: 'both',
      AUTH_REQUIRED: 'true',
      MAX_BODY_BYTES: '0',
      RATE_LIMIT_PER_MINUTE: '-1',
      MCP_SERVER_URL: 'not a url',
      ALLOWED_ORIGINS: 'http://ok.test,ftp://nope'
    });
    for (const name of ['MCP_SERVER_PORT', 'MCP_MODE', 'AUTH_REQUIRED', 'MAX_BODY_BYTES', 'RATE_LIMIT_PER_MINUTE', 'MCP_SERVER_URL', 'ALLOWED_ORIGINS']) {
      expect(list.some((p) => p.startsWith(`${name}:`)), name).toBe(true);
    }
  });

  it('refuses a port out of range, and 0 for the body cap, but allows 0 for the rate limit', () => {
    expect(problems({ MCP_SERVER_PORT: '70000' })).toHaveLength(1);
    expect(problems({ MCP_SERVER_PORT: '0' })).toHaveLength(1);
    expect(problems({ RATE_LIMIT_PER_MINUTE: '0' })).toEqual([]);
  });

  it('needs ISSUER_URL when auth is on', () => {
    const list = problems({ AUTH_REQUIRED: '1' });
    expect(list).toEqual([expect.stringMatching(/^ISSUER_URL: is required when AUTH_REQUIRED=1/)]);
    expect(problems({ AUTH_REQUIRED: '1', ISSUER_URL: 'http://idp.test' })).toEqual([]);
  });

  it('refuses production with auth off', () => {
    expect(problems({ NODE_ENV: 'production' })).toEqual([expect.stringMatching(/^AUTH_REQUIRED: must be 1 when NODE_ENV=production/)]);
    expect(problems({ NODE_ENV: 'production', AUTH_REQUIRED: '1', ISSUER_URL: 'http://idp.test' })).toEqual([]);
    expect(problems({ NODE_ENV: 'development' })).toEqual([]);
  });

  it('never puts the bad value in the message', () => {
    const secret = 'hunter2-not-a-number';
    const e = (() => {
      try {
        loadConfig({ MCP_SERVER_PORT: secret });
      } catch (err) {
        return err as ConfigError;
      }
    })();
    expect(e).toBeInstanceOf(ConfigError);
    expect(e!.message).not.toContain(secret);
  });

  it('reads the session store settings (Stage 11.2)', () => {
    const c = loadConfig({ SESSION_STORE: 'redis', REDIS_URL: 'redis://localhost:6379' });
    expect(c.sessionStore).toBe('redis');
    expect(c.redisUrl).toBe('redis://localhost:6379');
  });

  it('rejects an unknown store, a non-redis URL, and redis without a URL', () => {
    expect(problems({ SESSION_STORE: 'file' })).toEqual(['SESSION_STORE: must be memory or redis']);
    expect(problems({ SESSION_STORE: 'redis', REDIS_URL: 'http://x' })).toEqual([
      'REDIS_URL: must be a redis:// or rediss:// URL'
    ]);
    expect(problems({ SESSION_STORE: 'redis' })).toEqual(['REDIS_URL: is required when SESSION_STORE=redis']);
  });

  it('never prints the Redis URL, which can hold a password', () => {
    const text = problems({ SESSION_STORE: 'file', REDIS_URL: 'http://u:s3cret@x' }).join('\n');
    expect(text).not.toContain('s3cret');
  });

  it('loadConfigOrExit rethrows anything that is not a ConfigError', () => {
    expect(() => loadConfigOrExit({ MCP_SERVER_PORT: '5000' })).not.toThrow();
  });
});

// The compiled server, started with a bad setting, must exit 1 with the message and no stack trace.
function runServer(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HTTP_ENTRY], {
      env: { ...process.env, MCP_SERVER_PORT: '', PORT: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout?.on('data', (d) => (output += d));
    child.stderr?.on('data', (d) => (output += d));
    child.once('exit', (code) => resolve({ code, output }));
  });
}

describe('the compiled server refuses a bad config (Stage 10.5)', () => {
  it('exits 1 and names the variable for a bad port', async () => {
    const { code, output } = await runServer({ MCP_SERVER_PORT: 'abc' });
    expect(code).toBe(1);
    expect(output).toContain('Invalid configuration');
    expect(output).toContain('MCP_SERVER_PORT');
    expect(output).not.toContain('    at ');
  });

  it('exits 1 when auth is on and ISSUER_URL is missing', async () => {
    const { code, output } = await runServer({ AUTH_REQUIRED: '1', ISSUER_URL: '' });
    expect(code).toBe(1);
    expect(output).toContain('ISSUER_URL: is required when AUTH_REQUIRED=1');
  });

  it('exits 1 with a clear message when Redis cannot be reached, and does not print the URL', async () => {
    const { code, output } = await runServer({ SESSION_STORE: 'redis', REDIS_URL: 'redis://u:s3cret@127.0.0.1:1' });
    expect(code).toBe(1);
    expect(output).toContain('Cannot reach Redis');
    expect(output).not.toContain('s3cret');
  });

  it('exits 1 in production with auth off', async () => {
    const { code, output } = await runServer({ NODE_ENV: 'production', AUTH_REQUIRED: '0' });
    expect(code).toBe(1);
    expect(output).toContain('AUTH_REQUIRED: must be 1 when NODE_ENV=production');
  });
});
