import { audienceServerId, oathweaveAudience } from './identity.js';

export type ExecutorMode = 'disabled' | 'pull';

/** The permission Magnus's service token needs on the pull routes. */
export const DEPLOYMENT_EXECUTE_PERMISSION = 'hiveskills:deployments:execute';

/** `HIVE_SKILLS_EXECUTOR_MODE`: disabled (unset or blank) or pull. */
export function parseExecutorMode(raw: string | undefined): ExecutorMode {
  const value = raw?.trim();
  if (!value || value === 'disabled') return 'disabled';
  if (value === 'pull') return 'pull';
  throw new Error('HIVE_SKILLS_EXECUTOR_MODE must be disabled or pull. Push delivery was retired. Configure Magnus pull delivery');
}

export const PULL_LEASE_DEFAULT_SECONDS = 180;
export const PULL_LEASE_MIN_SECONDS = 30;
export const PULL_LEASE_MAX_SECONDS = 900;

/** `HIVE_SKILLS_PULL_LEASE_SECONDS`: how long Magnus holds a pulled deployment before it returns to the queue. */
export function parsePullLeaseSeconds(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) return PULL_LEASE_DEFAULT_SECONDS;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < PULL_LEASE_MIN_SECONDS || seconds > PULL_LEASE_MAX_SECONDS) {
    throw new Error(`HIVE_SKILLS_PULL_LEASE_SECONDS must be an integer from ${PULL_LEASE_MIN_SECONDS} to ${PULL_LEASE_MAX_SECONDS}`);
  }
  return seconds;
}

/**
 * Settings that contradict pull mode stop the start: in pull mode HiveSkills holds no way to call
 * Magnus, and Magnus can only authenticate with an Oathweave service token.
 */
export function checkExecutorSettings(env: NodeJS.ProcessEnv): void {
  const mode = parseExecutorMode(env.HIVE_SKILLS_EXECUTOR_MODE);
  if (env.HIVE_SKILLS_MAGNUS_EXECUTOR_JSON?.trim())
    throw new Error('HIVE_SKILLS_MAGNUS_EXECUTOR_JSON must be unset. Configure Magnus to pull approved deployments.');
  if (env.HIVE_SKILLS_DEPLOY_SCRIPT?.trim() || env.HIVE_SKILLS_DEPLOYMENT_WORKER_ENABLED === 'true')
    throw new Error('Remove the legacy deployment worker settings. This registry cannot run host scripts.');
  if (mode !== 'pull') return;
  parsePullLeaseSeconds(env.HIVE_SKILLS_PULL_LEASE_SECONDS);
  if (!env.OATHWEAVE_ISSUER?.trim() || !env.OATHWEAVE_JWKS_URL?.trim() || !env.OATHWEAVE_USERINFO_URL?.trim()) {
    throw new Error('HIVE_SKILLS_EXECUTOR_MODE=pull needs OATHWEAVE_ISSUER, OATHWEAVE_JWKS_URL and OATHWEAVE_USERINFO_URL: Magnus authenticates with an Oathweave service token');
  }
  pullRegistryId(env);
}

export const PULL_REGISTRY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * The ID Magnus knows this registry by in pull mode: `HIVE_SKILLS_REGISTRY_ID`, or else the server ID
 * of a per-server `OATHWEAVE_AUDIENCE` (`hiveskills@<serverId>`). Magnus's posture reports must name
 * it. A per-server audience is required even with an explicit registry ID.
 */
export function pullRegistryId(env: NodeJS.ProcessEnv): string {
  const serverId = audienceServerId(oathweaveAudience(env.OATHWEAVE_AUDIENCE));
  if (!serverId) throw new Error('HIVE_SKILLS_EXECUTOR_MODE=pull requires OATHWEAVE_AUDIENCE=hiveskills@<serverId>');
  const explicit = env.HIVE_SKILLS_REGISTRY_ID?.trim();
  if (!explicit) return serverId;
  if (!PULL_REGISTRY_ID_PATTERN.test(explicit)) throw new Error('HIVE_SKILLS_REGISTRY_ID must be 1-63 lowercase letters, digits or dashes, starting with a letter or digit');
  return explicit;
}

export const executorMode = (): ExecutorMode => parseExecutorMode(process.env.HIVE_SKILLS_EXECUTOR_MODE);
export const pullLeaseMs = (): number => parsePullLeaseSeconds(process.env.HIVE_SKILLS_PULL_LEASE_SECONDS) * 1000;
