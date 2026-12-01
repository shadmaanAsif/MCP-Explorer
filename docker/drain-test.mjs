// Stage 12.5: the drain test. Needs the stack from compose.scale.yml running, started with the
// servers pointed at the slow stand-in this script runs (see the command below).
//
//   OPEN_METEO_URL=http://host.docker.internal:4797 docker compose -f docker/compose.scale.yml up -d --wait
//   node docker/drain-test.mjs
//
// What it does:
//   0. start a slow stand-in for Open-Meteo on this machine (every answer takes DELAY_MS)
//   1. open a session through the proxy and start a get_weather_batch call (4 places, so about
//      4 x DELAY_MS) that streams progress
//   2. find the instance that is running the call, and `docker compose stop` it while the call runs
//   3. while it drains: /readyz inside it says "shutting down", and a new request through the
//      proxy is still answered (by the other instance)
//   4. the call finishes with every progress message and its result, `stop` returns within
//      Docker's timeout, and the container exited with code 0
// Plain Node (fetch + docker CLI), no dependencies.
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const PROXY = process.env.PROXY_URL ?? 'http://localhost:4790/mcp';
const STUB_PORT = Number(process.env.STUB_PORT ?? 4797);
const DELAY_MS = Number(process.env.DELAY_MS ?? 1000);
const PLACES = 4;
const COMPOSE = fileURLToPath(new URL('./compose.scale.yml', import.meta.url));
const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const composeArgs = (...args) => ['compose', '-f', COMPOSE, ...args];
const compose = (...args) => execFileSync('docker', composeArgs(...args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const composeAsync = (...args) =>
  new Promise((resolve) => {
    const started = Date.now();
    execFile('docker', composeArgs(...args), { encoding: 'utf8' }, (error, stdout, stderr) =>
      resolve({ ok: !error, stdout, stderr, ms: Date.now() - started })
    );
  });
const logsOf = (service) => compose('logs', '--no-color', '--no-log-prefix', service);
const count = (text, needle) => text.split(needle).length - 1;
const listening = (service) => count(logsOf(service), 'server running on');
async function waitListening(service, before) {
  for (let i = 0; i < 60 && listening(service) === before; i++) await sleep(500);
}

let failed = false;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};

// ---- 0. a slow stand-in for Open-Meteo ------------------------------------
const GOOD_BODY = JSON.stringify({
  current: { temperature_2m: 12.3, wind_speed_10m: 4.5 },
  current_units: { temperature_2m: '°C', wind_speed_10m: 'km/h' }
});
const stub = createServer((_req, res) => {
  setTimeout(() => res.writeHead(200, { 'Content-Type': 'application/json' }).end(GOOD_BODY), DELAY_MS);
});
await new Promise((resolve, reject) => {
  stub.once('error', reject);
  stub.listen(STUB_PORT, '0.0.0.0', resolve);
});
console.log(`slow weather stand-in on port ${STUB_PORT}, ${DELAY_MS} ms per answer`);

// The servers must be using it, or the call will not be slow and the test proves nothing.
const STUB_URL_IN_CONTAINERS = `http://host.docker.internal:${STUB_PORT}`;
try {
  const url = compose('exec', '-T', 'server-a', 'printenv', 'OPEN_METEO_URL').trim();
  if (url !== STUB_URL_IN_CONTAINERS) throw new Error(`server-a uses ${url}`);
} catch (error) {
  console.error(`The servers are not pointed at the stand-in (${error.message}). Start the stack with:`);
  console.error(`  OPEN_METEO_URL=${STUB_URL_IN_CONTAINERS} docker compose -f docker/compose.scale.yml up -d --wait`);
  stub.close();
  process.exit(1);
}

// ---- token and session ------------------------------------------------------
const ISSUER_CLI = 'packages/server/build/auth/issuer-cli.js';
const TOKEN = compose('exec', '-T', 'issuer', 'node', ISSUER_CLI, 'token', '--sub', 'alice', '--scope', 'mcp:tools weather:use').trim();

function reply(text) {
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  if (data.length) return JSON.parse(data[data.length - 1]);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
const headersFor = (sessionId) => ({
  ...HEADERS,
  Authorization: `Bearer ${TOKEN}`,
  ...(sessionId ? { 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': '2025-11-25' } : {})
});
const send = (body, sessionId) => fetch(PROXY, { method: 'POST', headers: headersFor(sessionId), body: JSON.stringify(body) });

const init = await send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'drain-test', version: '0' } }
});
const sessionId = init.headers.get('mcp-session-id');
await init.text();
if (!sessionId) {
  console.error(`no session from ${PROXY}; is the stack up?`);
  stub.close();
  process.exit(1);
}
await (await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).text();
console.log(`session ${sessionId} opened through the proxy`);

// ---- 1. start the slow call -------------------------------------------------
const requestLines = (service) => count(logsOf(service), 'POST /mcp 200');
const before = { 'server-a': requestLines('server-a'), 'server-b': requestLines('server-b') };
const locations = Array.from({ length: PLACES }, (_, i) => ({ name: `P${i}`, latitude: 10 + i, longitude: 20 + i }));
const callStarted = Date.now();
const callResponse = send(
  {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_weather_batch', arguments: { locations }, _meta: { progressToken: 'p1' } }
  },
  sessionId
).then(async (res) => ({ status: res.status, text: await res.text(), ms: Date.now() - callStarted }));

// ---- 2. which instance runs it? the one that wrote a new request line -----------
let runner;
for (let i = 0; i < 40 && !runner; i++) {
  await sleep(100);
  runner = ['server-a', 'server-b'].find((s) => requestLines(s) > before[s]);
}
check(runner !== undefined, 'found the instance that is running the call', runner);
if (!runner) {
  stub.close();
  process.exit(1);
}
const other = runner === 'server-a' ? 'server-b' : 'server-a';

console.log(`stopping ${runner} while the call is running ...`);
const stopping = composeAsync('stop', runner);

// ---- 3. while it drains -------------------------------------------------------
for (let i = 0; i < 50 && !logsOf(runner).includes('shutdown: SIGTERM'); i++) await sleep(100);
check(logsOf(runner).includes('shutdown: SIGTERM, waiting up to'), `${runner} began draining on SIGTERM`);

try {
  const out = compose(
    'exec',
    '-T',
    runner,
    'node',
    '-e',
    "fetch('http://127.0.0.1:4771/readyz').then(async r => console.log(r.status, await r.text()))"
  ).trim();
  check(out.startsWith('503') && out.includes('shutting down'), `${runner} says "shutting down" on /readyz while it drains`, out);
} catch (error) {
  check(false, `${runner} says "shutting down" on /readyz while it drains`, `could not ask it: ${String(error.message).split('\n')[0]}`);
}

const during = await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } }, sessionId);
const duringMessage = reply(await during.text());
check(
  during.status === 200 && duringMessage?.result?.content?.[0]?.text === '5',
  `a new request through the proxy is answered while ${runner} drains (by ${other})`,
  `HTTP ${during.status}`
);

// ---- 4. the call finishes, and the stop is clean ------------------------------
const call = await callResponse;
const progress = count(call.text, 'notifications/progress');
check(call.status === 200 && progress === PLACES && call.text.includes('"result"'), 'the call finished with every progress message and its result', `${progress} of ${PLACES} progress messages, ${call.ms} ms`);

const stopped = await stopping;
check(stopped.ok && stopped.ms < 10_000, `docker stop returned within Docker's own 10 s default`, `${stopped.ms} ms`);
const exitCode = execFileSync('docker', ['inspect', '-f', '{{.State.ExitCode}}', compose('ps', '-aq', runner).trim()], { encoding: 'utf8' }).trim();
check(exitCode === '0', `${runner} exited with code 0`, `exit code ${exitCode}`);
const logs = logsOf(runner);
check(/shutdown: SIGTERM, waiting up to \d+ms for [1-9]\d* request\(s\) in flight/.test(logs) && /shutdown: all requests finished after \d+ms/.test(logs), `${runner}'s log shows the drain`);

console.log(`starting ${runner} again ...`);
const listeningBefore = listening(runner);
compose('start', runner);
// Leave the stack ready for the next run: the instance must be listening, and nginx skips a
// server for 5 s after a failed attempt (proxy.conf), as in the kill test.
await waitListening(runner, listeningBefore);
await sleep(6000);
stub.close();

console.log(failed ? '\nDRAIN TEST FAILED' : '\nDRAIN TEST PASSED');
process.exit(failed ? 1 : 0);
