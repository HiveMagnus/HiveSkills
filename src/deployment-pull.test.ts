// Pull mode over HTTP: Magnus leases approved deployments, reports outcomes and target readiness
// with an Oathweave service token for this registry's audience. This registry is configured with a
// per-server audience (OATHWEAVE_AUDIENCE) to show that only that audience is accepted.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const temporary = mkdtempSync(join(tmpdir(), 'hive-skills-pull-test-'));
process.env.HIVE_AUTO_MIGRATE = 'true';
process.env.HIVE_SKILLS_DATA_DIR = temporary;
process.env.HIVE_SKILLS_SESSION_SECRET = 'pull-mode-test-secret-0123456789abcdef';
process.env.HIVE_SKILLS_ADMIN_USERS = 'admin';
process.env.HIVE_SKILLS_PUBLIC_URL = 'https://registry.test:4030';
process.env.HIVE_SKILLS_TARGETS = 'agent-1=deploy@agent-host.test';
process.env.OATHWEAVE_ISSUER = 'https://identity.example.com';
process.env.OATHWEAVE_JWKS_URL = 'https://identity.example.com/jwks';
process.env.OATHWEAVE_USERINFO_URL = 'https://identity.example.com/userinfo';
process.env.OATHWEAVE_AUDIENCE = 'hiveskills@lab-agents-1';
process.env.HIVESKILLS_OATHWEAVE_IDENTITIES_JSON = JSON.stringify([
  { issuer: process.env.OATHWEAVE_ISSUER, subject: 'fake-admin', localId: 'admin' },
]);
delete process.env.HIVE_SKILLS_MAGNUS_EXECUTOR_JSON;
const keys = await generateKeyPair('RS256');
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'test' }] };
const originalFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = async (input, init) => {
  if (String(input).endsWith('/jwks')) return Response.json(jwks);
  if (String(input).endsWith('/userinfo')) {
    const token = new Headers(init?.headers).get('authorization')?.split(' ')[1] ?? '';
    return Response.json({ sub: (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { sub: string }).sub });
  }
  outbound.push(String(input));
  return new Response('unexpected', { status: 599 });
};

await (await import('./upgrade.js')).skillsMigration([], true);
const app = (await import('./app.js')).default;
const { deploymentJournal, store } = await import('./db.js');

after(() => {
  globalThis.fetch = originalFetch;
  delete process.env.HIVE_SKILLS_EXECUTOR_MODE;
  delete process.env.OATHWEAVE_AUDIENCE;
  rmSync(temporary, { recursive: true, force: true });
});

const url = 'https://registry.test';
const sign = (subject: string, claims: Record<string, unknown>, audience: string) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setSubject(subject).setIssuer(process.env.OATHWEAVE_ISSUER!)
    .setAudience(audience).setJti('fake-jti').setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
const magnusToken = (permissions = ['hiveskills:deployments:execute'], audience = 'hiveskills@lab-agents-1') =>
  sign('magnus-ops', { actorType: 'SERVICE_ACCOUNT', token_type: 'access', clientId: 'magnus-ops', roles: [], permissions }, audience);
const userToken = (authTime = Math.floor(Date.now() / 1000)) =>
  sign('fake-admin', { actorType: 'USER', sessionId: 'fake-session', clientId: 'hivexui-agents--lab-agents-1',
    hive_installation: 'lab-agents-1', auth_time: authTime,
    roles: ['SUPER_ADMIN'], permissions: ['hiveskills:deployments:execute', 'hiveskills:admin'] }, 'hiveskills@lab-agents-1');
const bearer = async (token?: Promise<string>) => ({ authorization: `Bearer ${await (token ?? magnusToken())}` });
/** Magnus's token for the result and posture calls. */
const magnus = await bearer();
const admin = await bearer(userToken());
const call = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
  const response = await app.request(url + path, {
    method: init.method ?? 'GET',
    headers: { ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as Record<string, any> : null };
};
const approvedJob = async (): Promise<string> => {
  const preview = await call('/admin/deployments/agent-1', { method: 'POST', headers: admin });
  assert.equal(preview.status, 201, JSON.stringify(preview.body));
  const stale = await call(`/admin/deployments/jobs/${preview.body!.id}/approve`, { method: 'POST',
    headers: await bearer(userToken(Math.floor(Date.now() / 1000) - 301)),
    body: { publicationSha256: preview.body!.publication_sha256 } });
  assert.equal(stale.status, 403);
  assert.equal(stale.body?.error?.code, 'step_up_required');
  const approval = await call(`/admin/deployments/jobs/${preview.body!.id}/approve`, { method: 'POST', headers: admin, body: { publicationSha256: preview.body!.publication_sha256 } });
  assert.equal(approval.status, 202, JSON.stringify(approval.body));
  return String(preview.body!.id);
};
const posture = { registryId: 'lab-agents-1', target: 'agent-1', nodeId: 'node-a', agentTarget: 'agent-1', ready: true, reason: 'ready', configurationSha256: 'c'.repeat(64), clientSha256: null, observedAt: '2026-12-10T12:00:00.000Z' };

test('a linked registry without pull configured keeps the pull routes closed and rejects browser deployment', async () => {
  const enroll = await call('/admin/targets/agent-1/enroll', { method: 'POST', headers: admin, body: { channel: 'stable' } });
  assert.equal(enroll.status, 201);
  for (const [path, method, body] of [['/v1/deployments/pending', 'GET'], ['/v1/deployments/00000000-0000-4000-8000-000000000000/result', 'POST', {}], ['/v1/targets/agent-1/posture', 'PUT', posture]] as const) {
    const answer = await call(path, { method, headers: await bearer(), ...(body ? { body } : {}) });
    assert.equal(answer.status, 409, path);
    assert.equal(answer.body?.error?.code, 'executor_disabled');
  }
  assert.equal((await call('/admin/deployments/capabilities', { headers: admin })).body?.enabled, false);
  assert.equal((await call('/admin/deployments/agent-1', { method: 'POST', headers: admin })).status, 503);
});

test('pull mode: only a service token for this audience with hiveskills:deployments:execute may pull', async () => {
  process.env.HIVE_SKILLS_EXECUTOR_MODE = 'pull';
  const pending = (headers: Record<string, string>) => call('/v1/deployments/pending', { headers });
  assert.equal((await pending({})).status, 401);
  assert.equal((await pending({ authorization: 'Bearer not-a-token' })).status, 401);
  assert.equal((await pending(await bearer(magnusToken(['hiveskills:deployments:execute'], 'hiveskills')))).status, 401, 'the product-wide audience is not this server');
  assert.equal((await pending(await bearer(magnusToken(['hiveskills:deployments:execute'], 'hiveskills@lab-agents-2')))).status, 401, 'nor is another server');
  assert.equal((await pending(await bearer(magnusToken(['hiveskills:admin'])))).status, 403);
  assert.equal((await pending(await bearer(userToken()))).status, 403, 'a person cannot pull');
  const none = await pending(await bearer());
  assert.equal(none.status, 204);
  assert.equal(none.headers.get('cache-control'), 'no-store');
  assert.equal((await call('/admin/deployments/capabilities', { headers: admin })).body?.enabled, true);
});

test('pull mode: Magnus leases an approved deployment, reports once, and a lost answer can be repeated', async () => {
  const id = await approvedJob();
  const offer = await call('/v1/deployments/pending', { headers: await bearer() });
  assert.equal(offer.status, 200);
  assert.equal(offer.headers.get('cache-control'), 'no-store');
  const job = deploymentJournal.get(id);
  assert.deepEqual(Object.keys(offer.body!).sort(), ['approvedBy', 'attempt', 'id', 'kind', 'leaseExpiresAt', 'leaseId', 'magnusJobId', 'manifest', 'publicationSha256', 'target']);
  assert.equal(offer.body!.id, id);
  assert.equal(offer.body!.kind, 'dispatch');
  assert.equal(offer.body!.attempt, 1);
  assert.equal(offer.body!.target, 'agent-1');
  assert.equal(offer.body!.approvedBy, 'admin');
  assert.equal(offer.body!.publicationSha256, job.publication_sha256);
  assert.deepEqual(offer.body!.manifest, JSON.parse(String(job.manifest_json)));
  assert.equal((await call('/v1/deployments/pending', { headers: await bearer() })).status, 204);
  const result = (body: unknown) => call(`/v1/deployments/${id}/result`, { method: 'POST', headers: magnus, body });
  const done = { leaseId: offer.body!.leaseId, jobId: 'hiveskills-magnus-job', status: 'completed', result: 'Exact approved publication synchronized' };
  assert.equal((await result({ ...done, extra: true })).status, 400);
  assert.equal((await result({ ...done, leaseId: '00000000-0000-4000-8000-000000000000' })).status, 409);
  const settled = await result(done);
  assert.equal(settled.status, 200);
  assert.equal(settled.body!.status, 'completed');
  assert.equal(settled.body!.magnus_job_id, 'hiveskills-magnus-job');
  assert.equal((await result(done)).status, 200, 'the same report again');
  assert.equal((await result({ ...done, status: 'failed' })).status, 409);
  assert.equal((await call(`/v1/deployments/00000000-0000-4000-8000-000000000009/result`, { method: 'POST', headers: magnus, body: done })).status, 404);
});

test('pull mode: an operator reconcile offers the job to Magnus instead of calling it', async () => {
  const id = await approvedJob();
  const offer = await call('/v1/deployments/pending', { headers: await bearer() });
  const running = await call(`/v1/deployments/${id}/result`, { method: 'POST', headers: magnus, body: { leaseId: offer.body!.leaseId, jobId: 'hiveskills-magnus-job-2', status: 'unknown', result: 'Receipt unavailable; original operation retained' } });
  assert.equal(running.body!.status, 'unknown');
  assert.equal((await call('/v1/deployments/pending', { headers: await bearer() })).status, 204);
  const requested = await call(`/admin/deployments/jobs/${id}/reconcile`, { method: 'POST', headers: admin });
  assert.equal(requested.status, 202);
  const reconcile = await call('/v1/deployments/pending', { headers: await bearer() });
  assert.equal(reconcile.body!.kind, 'reconcile');
  assert.equal(reconcile.body!.magnusJobId, 'hiveskills-magnus-job-2');
  const settled = await call(`/v1/deployments/${id}/result`, { method: 'POST', headers: magnus, body: { leaseId: reconcile.body!.leaseId, jobId: 'hiveskills-magnus-job-2', status: 'completed', result: 'Exact approved publication synchronized' } });
  assert.equal(settled.body!.status, 'completed');
});

test('pull mode: Magnus reports target readiness and operators read it', async () => {
  const put = (target: string, body: unknown) => call(`/v1/targets/${target}/posture`, { method: 'PUT', headers: magnus, body });
  assert.equal((await call('/admin/targets/agent-1/posture', { headers: admin })).status, 404);
  assert.equal((await put('agent-1', { ...posture, target: 'agent-2' })).status, 400);
  assert.equal((await put('agent-1', { ...posture, secret: 'x' })).status, 400);
  assert.equal((await put('agent-9', { ...posture, target: 'agent-9' })).status, 404);
  const otherRegistry = await put('agent-1', { ...posture, registryId: 'lab-agents-2' });
  assert.equal(otherRegistry.status, 409, 'a report for another registry is refused');
  assert.equal((await call('/admin/targets/agent-1/posture', { headers: admin })).status, 404, 'and not stored');
  const stored = await put('agent-1', posture);
  assert.equal(stored.status, 200);
  const read = await call('/admin/targets/agent-1/posture', { headers: admin });
  assert.equal(read.status, 200);
  assert.deepEqual({ ...read.body, receivedAt: undefined }, { ...posture, receivedAt: undefined });
  assert.equal((await call('/admin/targets/agent-1/posture', { headers: magnus })).status, 401, 'Magnus cannot use the operator read');
});

test('a deployment preview publishes exactly what the agent manifest serves the target', async () => {
  const bytes = Buffer.from('synthetic publication archive');
  const archivePath = join(temporary, 'publication-example-1.0.0.tgz');
  writeFileSync(archivePath, bytes);
  store.createSkill({ slug: 'publication-example', name: 'Publication example', description: 'Synthetic fixture', homepage: null, enabled: true });
  store.addRelease({ skillSlug: 'publication-example', version: '1.0.0', sha256: createHash('sha256').update(bytes).digest('hex'), archivePath, notes: null, createdAt: new Date().toISOString() });
  store.promoteRelease('publication-example', '1.0.0', 'canary');
  const enroll = await call('/admin/targets/agent-1/enroll', { method: 'POST', headers: admin, body: { channel: 'canary' } });
  assert.equal(enroll.status, 201);
  const manifest = await call('/v1/agent/manifest?target=agent-1', { headers: { authorization: `Bearer ${enroll.body!.token}` } });
  assert.equal(manifest.status, 200);
  const preview = await call('/admin/deployments/agent-1', { method: 'POST', headers: admin });
  assert.equal(preview.status, 201, JSON.stringify(preview.body));
  // The Hermes bridge refuses an approved publication unless this comparison holds exactly.
  const publication = (value: Record<string, any>) => JSON.stringify({ schemaVersion: value.schemaVersion, channel: value.channel ?? 'stable', skills: value.skills });
  const published = JSON.parse(String(preview.body!.manifest_json)) as Record<string, any>;
  assert.equal(publication(published), publication(manifest.body!));
  assert.deepEqual(published.skills, [{
    slug: 'publication-example', name: 'Publication example', version: '1.0.0', sha256: createHash('sha256').update(bytes).digest('hex'),
    compatibility: { minHermesVersion: null, maxHermesVersion: null },
    archiveUrl: 'https://registry.test:4030/v1/skills/publication-example/releases/1.0.0/archive?channel=canary',
  }]);
});

test('pull mode: a target disabled after approval is not offered and its job fails as in push mode', async () => {
  const id = await approvedJob();
  const disable = await call('/admin/targets/agent-1', { method: 'PUT', headers: admin, body: { host: 'agent-host.test', username: 'deploy', enabled: false } });
  assert.equal(disable.status, 200, JSON.stringify(disable.body));
  assert.equal((await call('/v1/deployments/pending', { headers: await bearer() })).status, 204);
  const job = deploymentJournal.get(id);
  assert.equal(job.status, 'failed');
  assert.equal(job.result, 'Target disabled before dispatch');
});

test('pull mode makes no outbound call', () => {
  assert.deepEqual(outbound, []);
});
