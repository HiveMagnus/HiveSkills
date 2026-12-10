import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporary = mkdtempSync(join(tmpdir(), 'hive-skills-executor-test-'));
process.env.HIVE_AUTO_MIGRATE = 'true';
process.env.HIVE_SKILLS_DATA_DIR = temporary;
process.env.HIVE_SKILLS_SESSION_SECRET = 'obviously-fake-executor-session-secret-0123456789';
process.env.HIVE_SKILLS_ADMIN_USERS = 'admin';
after(() => rmSync(temporary, { recursive: true, force: true }));

await (await import('./upgrade.js')).skillsMigration([], true);
const { store, deploymentJournal } = await import('./db.js');
const executor = await import('./magnus-deployment.js');

const secretFile = join(temporary, 'client-secret');
writeFileSync(secretFile, 'obviously-fake-client-secret\n');
chmodSync(secretFile, 0o600);
const oathweave = { tokenUrl: 'https://oathweave.example.com/oauth/token', clientId: 'hiveskills-executor', clientSecretFile: secretFile, audience: 'magnus-executor' };
const configure = (value: unknown) => { process.env.HIVE_SKILLS_MAGNUS_EXECUTOR_JSON = JSON.stringify(value); };

let issued = 0;
const tokenRequests: URLSearchParams[] = [];
// Each test uses its own job and target state; the provider is shared per client configuration.
executor.executorTokenProvider(oathweave, {
  fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
    tokenRequests.push(new URLSearchParams(String(init?.body)));
    issued++;
    return new Response(JSON.stringify({ access_token: `fake-token-${issued}`, token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch,
  failureBackoffMs: 0,
});

// A second client whose token endpoint is down.
const unavailable = { ...oathweave, clientId: 'hiveskills-executor-unavailable' };
executor.executorTokenProvider(unavailable, {
  fetch: (async () => new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  failureBackoffMs: 0,
});

const staticCredential = 'obviously-fake-static-fallback-credential-0123456789';
const fallbackFile = join(temporary, 'fallback-credential');
writeFileSync(fallbackFile, staticCredential);
chmodSync(fallbackFile, 0o600);

store.seedTarget({ name: 'agent-1', host: 'agent-1.example.com', username: 'deploy', enabled: true });
const job = () => {
  const preview = deploymentJournal.preview('agent-1', 'admin', { schemaVersion: 1, channel: 'stable', skills: [] });
  return String(preview.id);
};
const reply = (jobId: string) => ({ status: 200, body: JSON.stringify({ jobId, status: 'completed', result: 'activated' }) });

test('the executor configuration takes Oathweave, a credential file, or both', () => {
  const base = { url: 'https://magnus.example.com' };
  assert.equal(executor.executorConfiguration.safeParse({ ...base, credentialFile: '/x' }).success, true);
  assert.equal(executor.executorConfiguration.safeParse({ ...base, oathweave }).success, true);
  assert.equal(executor.executorConfiguration.safeParse(base).success, false);
  assert.equal(executor.executorConfiguration.safeParse({ ...base, credentialFile: '/x', oathweave }).success, true);
  assert.equal(executor.executorConfiguration.safeParse({ ...base, oathweave: { ...oathweave, tokenUrl: 'http://oathweave.example.com/token' } }).success, false);
  assert.equal(executor.executorConfiguration.safeParse({ ...base, oathweave: { ...oathweave, audience: undefined } }).success, false);
});

test('an Oathweave client sends a short-lived audience-bound token and re-authenticates once after 401', async () => {
  configure({ url: 'https://magnus.example.com', oathweave });
  const id = job();
  const seen: string[] = [];
  let first = true;
  const answer = await executor.executeMagnusJob(id, false, async (url, options) => {
    seen.push(options.bearer);
    assert.equal(url.pathname, `/api/v1/hiveskills/jobs/${id}`);
    assert.equal(options.method, 'POST');
    if (first) { first = false; return { status: 401, body: '' }; }
    return reply('magnus-job-1');
  });
  assert.deepEqual(answer, { jobId: 'magnus-job-1', status: 'completed', result: 'activated' });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1], 'the retry uses a fresh token');
  assert.equal(tokenRequests.at(-1)?.get('grant_type'), 'client_credentials');
  assert.equal(tokenRequests.at(-1)?.get('audience'), 'magnus-executor');
  // A cached token is reused, not fetched per call.
  const before = issued;
  await executor.executeMagnusJob(id, true, async () => reply('magnus-job-1'));
  assert.equal(issued, before);
});

test('a second 401 is a rejection, not another retry', async () => {
  configure({ url: 'https://magnus.example.com', oathweave });
  const id = job();
  let calls = 0;
  await assert.rejects(executor.executeMagnusJob(id, true, async () => { calls++; return { status: 401, body: '' }; }), /bounded job result/);
  assert.equal(calls, 2);
});

test('a static credential file is still accepted and never retried', async () => {
  const credentialFile = join(temporary, 'credential');
  writeFileSync(credentialFile, 'obviously-fake-static-credential-0123456789');
  chmodSync(credentialFile, 0o600);
  configure({ url: 'https://magnus.example.com', credentialFile });
  const id = job();
  let calls = 0;
  await assert.rejects(executor.executeMagnusJob(id, true, async (_url, options) => {
    calls++;
    assert.equal(options.bearer, 'obviously-fake-static-credential-0123456789');
    return { status: 401, body: '' };
  }));
  assert.equal(calls, 1);
  chmodSync(credentialFile, 0o644);
  await assert.rejects(executor.executeMagnusJob(id, true, async () => reply('x')), executor.ExecutorNotDispatchedError);
});

test('the worker fails a job whose credential is unavailable instead of marking it uncertain', async () => {
  const credentialFile = join(temporary, 'open-credential');
  writeFileSync(credentialFile, 'obviously-fake-static-credential-0123456789');
  chmodSync(credentialFile, 0o644);
  configure({ url: 'https://magnus.example.com', credentialFile });
  const id = job();
  const preview = deploymentJournal.get(id);
  deploymentJournal.approve(id, 'admin', String(preview.publication_sha256));
  const stop = executor.startMagnusDeploymentWorker();
  try {
    for (let wait = 0; wait < 40 && deploymentJournal.get(id).status !== 'failed'; wait++) await new Promise((resolve) => setTimeout(resolve, 100));
    const done = deploymentJournal.get(id);
    assert.equal(done.status, 'failed');
    assert.equal(done.result, 'Magnus executor credential unavailable; nothing was dispatched');
  } finally { await stop(); }
});

test('with both configured, the Oathweave token is preferred and the credential file is not used', async () => {
  configure({ url: 'https://magnus.example.com', oathweave, credentialFile: fallbackFile });
  const id = job();
  const seen: string[] = [];
  await executor.executeMagnusJob(id, false, async (_url, options) => { seen.push(options.bearer); return reply('magnus-job-2'); });
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /^fake-token-/);
});

test('with both configured, a token Magnus still refuses (401 after a fresh token, or 403) falls back to the credential file once', async () => {
  configure({ url: 'https://magnus.example.com', oathweave, credentialFile: fallbackFile });
  for (const refusal of [401, 403]) {
    const id = job();
    const seen: string[] = [];
    const answer = await executor.executeMagnusJob(id, false, async (_url, options) => {
      seen.push(options.bearer);
      return options.bearer === staticCredential ? reply('magnus-job-3') : { status: refusal, body: '' };
    });
    assert.equal(answer.jobId, 'magnus-job-3');
    assert.equal(seen.at(-1), staticCredential);
    assert.equal(seen.filter((bearer) => bearer === staticCredential).length, 1);
    // A 401 is retried with a fresh token first; a 403 is not.
    assert.equal(seen.length, refusal === 401 ? 3 : 2);
  }
});

test('with both configured, an unavailable token endpoint falls back to the credential file', async () => {
  configure({ url: 'https://magnus.example.com', oathweave: unavailable, credentialFile: fallbackFile });
  const id = job();
  const seen: string[] = [];
  await executor.executeMagnusJob(id, false, async (_url, options) => { seen.push(options.bearer); return reply('magnus-job-4'); });
  assert.deepEqual(seen, [staticCredential]);
});

test('without a credential file, an unavailable token endpoint dispatches nothing', async () => {
  configure({ url: 'https://magnus.example.com', oathweave: unavailable });
  const id = job();
  let calls = 0;
  await assert.rejects(executor.executeMagnusJob(id, false, async () => { calls++; return reply('x'); }), executor.ExecutorNotDispatchedError);
  assert.equal(calls, 0);
});

test('the fallback never follows an answer Magnus may have acted on, or a lost request', async () => {
  configure({ url: 'https://magnus.example.com', oathweave, credentialFile: fallbackFile });
  for (const status of [409, 500, 503]) {
    let calls = 0;
    await assert.rejects(executor.executeMagnusJob(job(), false, async () => { calls++; return { status, body: '' }; }), /bounded job result/);
    assert.equal(calls, 1, `no retry after ${status}`);
  }
  let calls = 0;
  await assert.rejects(executor.executeMagnusJob(job(), false, async () => { calls++; throw new Error('Magnus operation outcome requires reconciliation'); }), /reconciliation/);
  assert.equal(calls, 1);
});

test('an Oathweave-only configuration never falls back on a 403', async () => {
  configure({ url: 'https://magnus.example.com', oathweave });
  let calls = 0;
  await assert.rejects(executor.executeMagnusJob(job(), true, async () => { calls++; return { status: 403, body: '' }; }), /bounded job result/);
  assert.equal(calls, 1);
});

// Pull mode (HIVE_SKILLS_EXECUTOR_MODE=pull): Magnus fetches the work, so nothing is sent from here.
const modes = await import('./executor-mode.js');

test('the executor mode defaults to push and pull accepts only Oathweave-authenticated Magnus', () => {
  assert.equal(modes.parseExecutorMode(undefined), 'push');
  assert.equal(modes.parseExecutorMode(''), 'push');
  assert.equal(modes.parseExecutorMode('push'), 'push');
  assert.equal(modes.parseExecutorMode(' pull '), 'pull');
  assert.throws(() => modes.parseExecutorMode('poll'), /HIVE_SKILLS_EXECUTOR_MODE/);
  assert.equal(modes.parsePullLeaseSeconds(undefined), 180);
  assert.equal(modes.parsePullLeaseSeconds('30'), 30);
  assert.equal(modes.parsePullLeaseSeconds('900'), 900);
  for (const raw of ['29', '901', '1.5', 'soon']) assert.throws(() => modes.parsePullLeaseSeconds(raw), /HIVE_SKILLS_PULL_LEASE_SECONDS/, raw);
  const oathweaveEnv = { OATHWEAVE_ISSUER: 'https://identity.example.com', OATHWEAVE_JWKS_URL: 'https://identity.example.com/jwks', OATHWEAVE_USERINFO_URL: 'https://identity.example.com/userinfo' };
  // Push mode is unchanged: the executor JSON and missing Oathweave settings are both fine.
  modes.checkExecutorSettings({ HIVE_SKILLS_MAGNUS_EXECUTOR_JSON: '{}' });
  modes.checkExecutorSettings({});
  const pull = { HIVE_SKILLS_EXECUTOR_MODE: 'pull', ...oathweaveEnv, OATHWEAVE_AUDIENCE: 'hiveskills@lab-1' };
  modes.checkExecutorSettings(pull);
  assert.throws(() => modes.checkExecutorSettings({ ...pull, HIVE_SKILLS_MAGNUS_EXECUTOR_JSON: '{"url":"https://magnus.example.com"}' }), /must be unset/);
  assert.throws(() => modes.checkExecutorSettings({ HIVE_SKILLS_EXECUTOR_MODE: 'pull' }), /OATHWEAVE_ISSUER/);
  // The lease is a pull-mode setting: a bad value stops only a pull-mode start.
  modes.checkExecutorSettings({ HIVE_SKILLS_PULL_LEASE_SECONDS: '5' });
  modes.checkExecutorSettings({ HIVE_SKILLS_EXECUTOR_MODE: 'push', HIVE_SKILLS_PULL_LEASE_SECONDS: 'soon' });
  assert.throws(() => modes.checkExecutorSettings({ ...pull, HIVE_SKILLS_PULL_LEASE_SECONDS: '5' }), /HIVE_SKILLS_PULL_LEASE_SECONDS/);
  // Pull mode needs the registry ID Magnus's reports must name: the audience's server ID, or explicit.
  assert.equal(modes.pullRegistryId(pull), 'lab-1');
  assert.equal(modes.pullRegistryId({ ...pull, HIVE_SKILLS_REGISTRY_ID: 'skills-registry' }), 'skills-registry');
  for (const audience of [undefined, 'hiveskills']) {
    assert.throws(() => modes.checkExecutorSettings({ ...pull, OATHWEAVE_AUDIENCE: audience, HIVE_SKILLS_REGISTRY_ID: 'skills-registry' }), /requires OATHWEAVE_AUDIENCE/);
  }
  assert.equal(modes.pullRegistryId({ ...pull, OATHWEAVE_AUDIENCE: 'hiveskills@a' }), 'a');
  assert.throws(() => modes.pullRegistryId({ ...pull, HIVE_SKILLS_REGISTRY_ID: 'Bad_ID' }), /HIVE_SKILLS_REGISTRY_ID/);
});

test('pull mode enables Magnus deployments without the executor adapter; push mode still needs it', () => {
  const saved = process.env.HIVE_SKILLS_MAGNUS_EXECUTOR_JSON;
  delete process.env.HIVE_SKILLS_MAGNUS_EXECUTOR_JSON;
  try {
    assert.equal(executor.magnusExecutorEnabled(), false);
    assert.throws(() => executor.requireMagnusExecutor(), /explicitly configured Magnus job adapter/);
    process.env.HIVE_SKILLS_EXECUTOR_MODE = 'pull';
    assert.equal(executor.magnusExecutorEnabled(), true);
    executor.requireMagnusExecutor();
  } finally {
    delete process.env.HIVE_SKILLS_EXECUTOR_MODE;
    if (saved !== undefined) process.env.HIVE_SKILLS_MAGNUS_EXECUTOR_JSON = saved;
  }
});

test('in pull mode the Magnus worker neither recovers nor dispatches: approved work waits for Magnus to pull it', async () => {
  configure({ url: 'https://magnus.example.com', credentialFile: fallbackFile });
  const id = job();
  deploymentJournal.approve(id, 'admin', String(deploymentJournal.get(id).publication_sha256));
  process.env.HIVE_SKILLS_EXECUTOR_MODE = 'pull';
  const stop = executor.startMagnusDeploymentWorker();
  try {
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(deploymentJournal.get(id).status, 'queued');
    const offer = deploymentJournal.leasePending(60_000);
    assert.equal(offer?.id, id);
    assert.equal(offer?.kind, 'dispatch');
    deploymentJournal.recordPulledResult(id, { leaseId: offer!.leaseId, jobId: 'magnus-pulled', status: 'completed', result: 'activated' });
    assert.equal(deploymentJournal.get(id).status, 'completed');
  } finally {
    await stop();
    delete process.env.HIVE_SKILLS_EXECUTOR_MODE;
  }
});
