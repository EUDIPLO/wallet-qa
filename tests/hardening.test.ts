// The run store, the engine's handling of a slow EUDIPLO, what is kept of disclosed claims,
// and the limits and headers of the HTTP API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { clientKey, createApp, rateLimiter } from '../src/app.js';
import { Engine } from '../src/testing/engine.js';
import type { Backend } from '../src/testing/eudiplo.js';
import { auditReport } from '../src/testing/report.js';
import { SqliteRunStore } from '../src/testing/store.js';
import type { Run, SessionEvidence } from '../src/testing/types.js';
import { testWorkspaces, WS } from './helpers.js';

class FakeBackend implements Backend {
  sessions = new Map<string, SessionEvidence>();
  deletes: string[] = [];
  /** While set, session() does not answer until release() is called. */
  private gate?: Promise<void>;
  release = () => {};
  hold() {
    this.gate = new Promise((resolve) => (this.release = resolve));
  }
  async start() {
    const sessionId = crypto.randomUUID();
    this.sessions.set(sessionId, { status: 'active' });
    return { sessionId, uri: `openid-credential-offer://?session=${sessionId}` };
  }
  async session(id: string) {
    await this.gate;
    return structuredClone(this.sessions.get(id)!);
  }
  async deleteSession(id: string) {
    this.deletes.push(id);
  }
  async setStatus() {}
  async health() {}
  async requestObject() {
    return '';
  }
}

const versions = { catalog: '', sdk: 'test', eudiplo: 'test' };
async function setup(options: { maxRunsPerWorkspace?: number } = {}) {
  const store = await new SqliteRunStore().init();
  const backend = new FakeBackend();
  const engine = new Engine(store, await testWorkspaces(), backend, {
    publicOrigin: 'https://qa.test',
    retentionMs: 3600000,
    pollMs: 0,
    versions,
    ...options,
  });
  return { store, backend, engine };
}
async function listen(app: ReturnType<typeof createApp>) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('a slow EUDIPLO answer for one run does not hold up other runs', async () => {
  const { engine, backend, store } = await setup();
  const { run: slow } = await engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' });
  backend.hold();
  const polling = engine.tick(slow.id);
  // While EUDIPLO has not answered, the store still takes writes: new runs and answers.
  const { run: other } = await engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' });
  await engine.store.update(other.id, async (r) => {
    r.reason = 'written while another run is being polled';
  });
  assert.equal((await store.get(other.id))!.reason, 'written while another run is being polled');
  // A second pass for the same run joins the first instead of polling again.
  assert.equal(engine.tick(slow.id), polling);
  backend.sessions.set(slow.steps[0].sessionId!, { status: 'completed' });
  backend.release();
  await polling;
  assert.equal((await store.get(slow.id))!.steps[0].session!.status, 'completed');
});

test('evidence that arrives after the run was deleted is dropped', async () => {
  const { engine, backend, store } = await setup();
  const { run } = await engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' });
  backend.hold();
  const polling = engine.tick(run.id);
  await new Promise((resolve) => setImmediate(resolve));
  await engine.store.update(run.id, async (r) => {
    r.deleted = true;
  });
  backend.sessions.set(run.steps[0].sessionId!, { status: 'completed' });
  backend.release();
  await polling;
  assert.equal((await store.get(run.id))!.steps[0].session, undefined);
});

test('disclosed claim values are dropped once a step is decided; the report keeps their hash', async () => {
  const { engine, backend, store } = await setup();
  const { run } = await engine.create({ workspaceId: WS, scenarioId: 'P-PID-AGE-SDJWT' });
  const credentials = [
    { id: 'pid-sd-jwt', values: [{ age_equal_or_over: { '18': true }, iss: 'x', vct: 'urn:eudi:pid:de:1', cnf: {} }] },
  ];
  backend.sessions.set(run.steps[0].sessionId!, { status: 'completed', credentials });
  await engine.tick(run.id);
  const decided = (await store.get(run.id))!;
  assert.equal(decided.steps[0].state, 'finished');
  assert.equal(decided.steps[0].assertions.find((a) => a.id === 'disclosure')!.status, 'passed');
  assert.equal(decided.steps[0].session!.credentials, undefined);
  assert.doesNotMatch(JSON.stringify(decided), /age_equal_or_over":\{"18":true/);
  const hash = auditReport(decided).evidence[0].verifiedClaimsSha256;
  assert.match(hash!, /^[0-9a-f]{64}$/);
  assert.equal(hash, decided.steps[0].claimsSha256);
});

test('a workspace holds a bounded number of runs', async () => {
  const { engine } = await setup({ maxRunsPerWorkspace: 2 });
  const first = await engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' });
  await engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' });
  await assert.rejects(
    engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' }),
    (error: { status?: number }) => error.status === 429,
  );
  await engine.delete(first.run.id);
  await engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' });
});

test('run store: queries by workspace, session and due date; a runs.json is imported once', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'wallet-qa-sqlite-'));
  const legacy = path.join(directory, 'runs.json');
  const file = path.join(directory, 'runs.db');
  try {
    const memory = await setup();
    const { run } = await memory.engine.create({ workspaceId: WS, scenarioId: 'I-EAA-NOTX' });
    const finished: Run = { ...structuredClone(run), id: crypto.randomUUID(), owner: 'other-workspace-000001', state: 'finished', steps: [] };
    await writeFile(legacy, JSON.stringify([run, finished]));

    let store = await new SqliteRunStore(file, legacy).init();
    assert.equal(await store.count(), 2);
    assert.equal((await stat(file)).mode & 0o077, 0);
    await assert.rejects(readFile(legacy), { code: 'ENOENT' });
    assert.deepEqual((await store.listByOwner(WS)).map((r) => r.id), [run.id]);
    assert.equal((await store.findBySession(run.steps[0].sessionId!))!.id, run.id);
    assert.equal(await store.findBySession('unknown'), undefined);
    assert.deepEqual((await store.listDue(new Date().toISOString())).map((r) => r.id), [run.id]);
    assert.deepEqual((await store.listDue(new Date(Date.now() + 2 * 3600000).toISOString())).length, 2);
    await store.delete(run.id);
    assert.equal(await store.findBySession(run.steps[0].sessionId!), undefined);
    await store.close();

    // A second start finds the database filled and leaves a new runs.json alone.
    await writeFile(legacy, JSON.stringify([run]));
    store = await new SqliteRunStore(file, legacy).init();
    assert.equal(await store.count(), 1);
    assert.ok(await readFile(legacy));
    await store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rate limiter: a fixed window per key, and one key per IPv4 address or IPv6 /64', () => {
  let time = 0;
  const check = rateLimiter(2, 60000, () => time);
  assert.equal(check('a'), 0);
  assert.equal(check('a'), 0);
  assert.equal(check('a'), 60);
  assert.equal(check('b'), 0);
  time = 59001;
  assert.equal(check('a'), 1);
  time = 60000;
  assert.equal(check('a'), 0);

  assert.equal(clientKey('203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), clientKey('2001:db8:1:2::1'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  assert.equal(clientKey('::1'), '0:0:0:0::/64');
  assert.equal(clientKey(undefined), 'unknown');
});

test('HTTP: limits per client address, security headers, and a request ID for failures', async () => {
  const { engine } = await setup();
  const failing = Object.create(engine) as Engine;
  failing.workspace = async () => {
    throw new Error('secret=hunter2 at https://eudiplo.internal/api');
  };
  const options = { publicDir: path.resolve('public'), publicOrigin: 'https://qa.example.org' };
  const limited = await listen(createApp(engine, { ...options, rateLimits: { workspaces: 2, runs: 1 }, trustProxy: 1 }));
  const broken = await listen(createApp(failing, { ...options, publicOrigin: 'https://localhost:8443' }));
  const errors: string[] = [];
  const original = console.error;
  console.error = (...values: unknown[]) => void errors.push(values.join(' '));
  try {
    const create = (address: string) =>
      fetch(`${limited.base}/v1/workspaces`, {
        ...json({ wallet: { name: 'W' } }),
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': address },
      });
    assert.equal((await create('198.51.100.1')).status, 201);
    assert.equal((await create('198.51.100.1')).status, 201);
    const refused = await create('198.51.100.1');
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers.get('retry-after')) > 0);
    // Another client is not affected, and reading is never limited.
    assert.equal((await create('198.51.100.2')).status, 201);
    assert.equal((await fetch(`${limited.base}/v1/scenarios`)).status, 200);
    assert.equal((await fetch(`${limited.base}/v1/workspaces/${WS}/runs`, json({ scenarioId: 'I-EAA-NOTX' }))).status, 201);
    assert.equal((await fetch(`${limited.base}/v1/workspaces/${WS}/runs`, json({ scenarioId: 'I-EAA-NOTX' }))).status, 429);

    const page = await fetch(`${limited.base}/v1/scenarios`);
    const csp = page.headers.get('content-security-policy')!;
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self';/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(page.headers.get('strict-transport-security'), 'max-age=31536000');
    assert.match(page.headers.get('x-request-id')!, /^[0-9a-f-]{36}$/);

    const failure = await fetch(`${broken.base}/v1/workspaces/${WS}`);
    assert.equal(failure.status, 500);
    // No HSTS on localhost: it would cover every port of the developer's machine.
    assert.equal(failure.headers.get('strict-transport-security'), null);
    const body = (await failure.json()) as { error: { message: string; requestId: string } };
    assert.equal(body.error.message, 'Internal service error');
    assert.equal(body.error.requestId, failure.headers.get('x-request-id'));
    const line = errors.find((e) => e.includes(body.error.requestId))!;
    assert.match(line, /GET \/v1\/workspaces\/:ws\): Error: secret=\[redacted\] at \[URL redacted\]/);
    assert.match(line, / \| at /);
    assert.doesNotMatch(line, /hunter2|eudiplo\.internal|test-workspace/);
  } finally {
    console.error = original;
    await limited.close();
    await broken.close();
  }
});
