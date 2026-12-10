import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
const temporary = mkdtempSync(join(tmpdir(), 'skills-rehearsal-test-'));
process.env.HIVE_SKILLS_DATA_DIR = temporary;
process.env.HIVE_SKILLS_SESSION_SECRET =
  'obviously-fake-worker-session-secret-0123456789';
process.env.HIVE_AUTO_MIGRATE = 'true';
await (await import('./upgrade.js')).skillsMigration([], true);
const { store } = await import('./db.js');
const { startDeploymentWorker } = await import('./deployment-worker.js');
after(() => rmSync(temporary, { recursive: true, force: true }));
const stopValues: Record<string, string> = {
  HIVE_REHEARSAL: 'true',
  HIVE_SKILLS_DEPLOYMENT_WORKER_ENABLED: 'false',
  // Pull mode: Magnus executes approved deployments, so legacy SSH execution stays off too.
  HIVE_SKILLS_EXECUTOR_MODE: 'pull',
};
for (const flag of Object.keys(stopValues)) {
  test(`${flag} prevents recovery and dispatch of existing jobs`, async () => {
    store.createDeployment(
      'fixture-' + flag.toLowerCase().replaceAll('_', '-'),
      'admin',
    );
    store.claimDeployment();
    const before = store.listDeployments();
    process.env[flag] = stopValues[flag];
    const stop = startDeploymentWorker();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await stop();
    assert.deepEqual(store.listDeployments(), before);
    delete process.env[flag];
  });
}

test('push mode (the default, HIVE_SKILLS_EXECUTOR_MODE unset or push) still runs the legacy worker', async () => {
  for (const value of [undefined, 'push']) {
    if (value === undefined) delete process.env.HIVE_SKILLS_EXECUTOR_MODE;
    else process.env.HIVE_SKILLS_EXECUTOR_MODE = value;
    // The target is not configured, so the worker that claims the job fails it without running anything.
    const target = 'fixture-push-' + (value ?? 'unset');
    const id = store.createDeployment(target, 'admin');
    const stop = startDeploymentWorker();
    await new Promise((resolve) => setTimeout(resolve, 1300));
    await stop();
    const job = store.listDeployments().find((row: { id: string }) => row.id === id) as { status: string } | undefined;
    assert.equal(job?.status, 'failed', String(value));
  }
  delete process.env.HIVE_SKILLS_EXECUTOR_MODE;
});
