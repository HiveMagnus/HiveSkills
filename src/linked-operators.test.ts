import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

test('a linked registry admits only the assigned Ops identity and its exact permissions', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'hiveskills-linked-'));
  const issuer = 'https://ops.example.com/api/oathweave';
  Object.assign(process.env, {
    HIVE_AUTO_MIGRATE: 'true',
    HIVE_SKILLS_DATA_DIR: temporary,
    HIVE_SKILLS_SESSION_SECRET: 'obviously-fake-linked-test-session-0123456789',
    HIVESKILLS_OATHWEAVE_IDENTITIES_JSON: '[]',
    OATHWEAVE_ISSUER: issuer,
    OATHWEAVE_JWKS_URL: issuer + '/oauth/jwks',
    OATHWEAVE_USERINFO_URL: issuer + '/oauth/userinfo',
    OATHWEAVE_AUDIENCE: 'hiveskills@agents-one',
  });
  const keys = await generateKeyPair('RS256');
  const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'linked' }] };
  let active = true;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input).endsWith('/jwks')
    ? Response.json(jwks) : active ? Response.json({ sub: 'assigned-user' }) : new Response(null, { status: 401 });
  try {
    await (await import('./upgrade.js')).skillsMigration([], true);
    const app = (await import('./app.js')).default;
    const headers = async (permission: string, installation: string | null, audience = 'hiveskills@agents-one') => {
      const token = await new SignJWT({
        actorType: 'USER', clientId: 'hivexui-agents--agents-one', sessionId: 'fixture-session',
        roles: ['FIXTURE'], permissions: [permission], ...(installation === null ? {} : { hive_installation: installation }),
      }).setProtectedHeader({ alg: 'RS256', kid: 'linked' }).setSubject('assigned-user').setIssuer(issuer)
        .setAudience(audience).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
      return { authorization: 'Bearer ' + token };
    };
    const reader = await headers('hiveskills:read', 'agents-one');
    const allowed = await app.request('/auth/me', { headers: reader });
    assert.equal(allowed.status, 200);
    const identity = await allowed.json() as { username: string; isAdmin: boolean };
    assert.match(identity.username, /^oathweave-[a-f0-9]{40}$/);
    assert.equal(identity.isAdmin, false);
    assert.equal((await app.request('/admin/skills', { headers: reader })).status, 403);
    const admin = await headers('hiveskills:admin', 'agents-one');
    assert.equal((await app.request('/admin/skills', { headers: admin })).status, 200);
    assert.equal((await app.request('/auth/me', { headers: await headers('hiveskills:admin', 'agents-two') })).status, 401);
    assert.equal((await app.request('/auth/me', { headers: await headers('hiveskills:admin', null) })).status, 401);
    assert.equal((await app.request('/auth/me', { headers: await headers('hiveskills:admin', 'agents-one', 'hiveskills@agents-two') })).status, 401);
    assert.equal((await app.request('/auth/login', { method: 'POST' })).status, 403);
    active = false;
    assert.equal((await app.request('/auth/me', { headers: admin })).status, 401);
  } finally {
    globalThis.fetch = savedFetch;
    rmSync(temporary, { recursive: true, force: true });
  }
});
