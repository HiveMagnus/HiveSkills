import { spawn } from 'node:child_process';
import { config } from './config.js';
import { store } from './db.js';
import { maintenanceActive } from './release/runtime.js';
import { executorMode } from './executor-mode.js';

/** Record a legacy job's outcome and audit it, so the audit export shows how a queued job ended. */
function recordOutcome(job: { id: string; target: string }, ok: boolean, code: string): void {
  store.finishDeployment(job.id, ok, code);
  store.audit('system', 'deployment.finished', job.target, { id: job.id, status: ok ? 'completed' : 'failed', result: code });
}

/** One local deployment at a time. Output may contain credentials: retain only exit codes. */
export function startDeploymentWorker(): () => Promise<void> {
  // Rehearsals must preserve queued/running outcomes as well as prevent dispatch.
  if (process.env.HIVE_SKILLS_MAGNUS_EXECUTOR_JSON) return async () => {};
  // Pull mode: Magnus executes approved deployments, so legacy SSH execution stays off as well.
  if (executorMode() === 'pull') return async () => {};
  if (process.env.HIVE_REHEARSAL === 'true' || process.env.HIVE_SKILLS_DEPLOYMENT_WORKER_ENABLED === 'false') return async () => {};
  let busy = false;
  let active = Promise.resolve();
  store.recoverDeployments();
  const timer = setInterval(() => {
    if (busy || maintenanceActive('/worker')) return;
    const job = store.claimDeployment();
    if (!job) return;
    busy = true;
    const target = store.getTarget(job.target);
    if (!target) { recordOutcome(job, false, 'target_disabled'); busy = false; return; }
    try {
      const child = spawn(config.deployScript, ['--target', target.name], {
        stdio: 'ignore', timeout: 120_000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
          HIVE_SKILLS_PUBLIC_URL: config.publicUrl, HIVE_SKILLS_TARGET_HOST: target.host,
          HIVE_SKILLS_TARGET_USER: target.username, HIVE_SKILLS_KEY_ONLY: 'true' },
      });
      let finished = false;
      let complete: () => void = () => {};
      active = new Promise<void>((done) => { complete = done; });
      const finish = (ok: boolean, code: string) => { if (finished) return; finished = true; recordOutcome(job, ok, code); busy = false; complete(); };
      child.once('error', () => finish(false, 'launch_failed'));
      child.once('close', (code) => finish(code === 0, code === 0 ? 'timer_installed' : `exit_${code ?? 'signal'}`));
    } catch { recordOutcome(job, false, 'launch_failed'); busy = false; }
  }, 1000);
  timer.unref();
  return async () => { clearInterval(timer); await active; };
}
