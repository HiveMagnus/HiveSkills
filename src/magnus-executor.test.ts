import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as modes from './executor-mode.js';

test('the executor mode defaults to disabled and pull accepts only Oathweave-authenticated Magnus', () => {
  assert.equal(modes.parseExecutorMode(undefined), 'disabled');
  assert.equal(modes.parseExecutorMode(''), 'disabled');
  assert.throws(() => modes.parseExecutorMode('push'), /retired/);
  assert.equal(modes.parseExecutorMode(' pull '), 'pull');
  assert.throws(() => modes.parseExecutorMode('poll'), /HIVE_SKILLS_EXECUTOR_MODE/);
  assert.equal(modes.parsePullLeaseSeconds(undefined), 180);
  assert.equal(modes.parsePullLeaseSeconds('30'), 30);
  assert.equal(modes.parsePullLeaseSeconds('900'), 900);
  for (const raw of ['29', '901', '1.5', 'soon']) assert.throws(() => modes.parsePullLeaseSeconds(raw), /HIVE_SKILLS_PULL_LEASE_SECONDS/, raw);
  const oathweaveEnv = { OATHWEAVE_ISSUER: 'https://identity.example.com', OATHWEAVE_JWKS_URL: 'https://identity.example.com/jwks', OATHWEAVE_USERINFO_URL: 'https://identity.example.com/userinfo' };
  assert.throws(() => modes.checkExecutorSettings({ HIVE_SKILLS_MAGNUS_EXECUTOR_JSON: '{}' }), /must be unset/);
  assert.throws(() => modes.checkExecutorSettings({ HIVE_SKILLS_DEPLOY_SCRIPT: '/tmp/example' }), /legacy deployment/);
  modes.checkExecutorSettings({});
  const pull = { HIVE_SKILLS_EXECUTOR_MODE: 'pull', ...oathweaveEnv, OATHWEAVE_AUDIENCE: 'hiveskills@lab-1' };
  modes.checkExecutorSettings(pull);
  assert.throws(() => modes.checkExecutorSettings({ ...pull, HIVE_SKILLS_MAGNUS_EXECUTOR_JSON: '{"url":"https://magnus.example.com"}' }), /must be unset/);
  assert.throws(() => modes.checkExecutorSettings({ HIVE_SKILLS_EXECUTOR_MODE: 'pull' }), /OATHWEAVE_ISSUER/);
  // The lease is a pull-mode setting: a bad value stops only a pull-mode start.
  modes.checkExecutorSettings({ HIVE_SKILLS_PULL_LEASE_SECONDS: '5' });
  assert.throws(() => modes.checkExecutorSettings({ HIVE_SKILLS_EXECUTOR_MODE: 'push' }), /retired/);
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
