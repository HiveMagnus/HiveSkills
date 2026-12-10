import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DeploymentTarget } from './types.js';
import { bundledDeployScript } from './paths.js';
import { parseHiveXuiUrl } from './hivexui-stub.js';
import { parseTrustedProxies } from './login-throttle.js';
import { parsePublisherKeys } from '../scripts/archive-utils.mjs';
import { parseRolloutPolicyEnv } from './rollout-policy.js';
import { checkExecutorSettings, parseExecutorMode } from './executor-mode.js';
import { oathweaveAudience } from './identity.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const port = Number(process.env.HIVE_SKILLS_PORT ?? '4030');
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('HIVE_SKILLS_PORT is invalid');

const host = process.env.HIVE_SKILLS_HOST ?? '127.0.0.1';
const dataDir = resolve(process.env.HIVE_SKILLS_DATA_DIR ?? './data');
mkdirSync(resolve(dataDir, 'archives'), { recursive: true, mode: 0o750 });

export const isLoopbackHost = (value: string): boolean =>
  value === 'localhost' || value === '::1' || /^127(?:\.\d{1,3}){3}$/.test(value);

export function resolveSessionSecret(env: NodeJS.ProcessEnv, bindHost: string): string {
  const configured = env.HIVE_SKILLS_SESSION_SECRET?.trim();
  if (configured) {
    if (configured.length < 32) throw new Error('HIVE_SKILLS_SESSION_SECRET must be at least 32 characters');
    return configured;
  }
  if (env.NODE_ENV !== 'production' && isLoopbackHost(bindHost)) {
    console.warn('HIVE_SKILLS_SESSION_SECRET is not set; using an ephemeral secret (sessions end on restart).');
    return randomBytes(32).toString('base64url');
  }
  throw new Error('HIVE_SKILLS_SESSION_SECRET must be configured');
}

/**
 * Parses `HIVE_SKILLS_TARGETS`, a comma-separated list of `name=user@host`
 * deployment targets, for example `agent-1=deploy@agent-host.example.com`.
 */
export function parseTargets(value: string | undefined): DeploymentTarget[] {
  if (!value?.trim()) return [];
  return value.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const match = /^([a-z0-9][a-z0-9-]{1,62})=([a-z_][a-z0-9_-]{0,31})@([a-zA-Z0-9][a-zA-Z0-9.-]{0,252})$/i.exec(entry);
    if (!match) throw new Error(`HIVE_SKILLS_TARGETS entry "${entry}" must look like name=user@host`);
    return { name: match[1]!.toLowerCase(), username: match[2]!, host: match[3]!, enabled: true };
  });
}

export const publicUrlFrom = (value: string | undefined, listenPort: number): string =>
  (value?.trim() || `https://localhost:${listenPort}`).replace(/\/+$/, '');

const publisherKeys = parsePublisherKeys(process.env.HIVE_SKILLS_PUBLISHER_KEYS);
const requireSignedReleases = process.env.HIVE_SKILLS_REQUIRE_SIGNED_RELEASES === 'true';
if (requireSignedReleases && publisherKeys.size === 0) throw new Error('HIVE_SKILLS_REQUIRE_SIGNED_RELEASES needs HIVE_SKILLS_PUBLISHER_KEYS');
const revocationKeys = parsePublisherKeys(process.env.HIVE_SKILLS_REVOCATION_KEYS);

/** `HIVE_SKILLS_REQUIRE_ENROLLED_TARGET`: true or false (the default). */
export function parseRequireEnrolledTarget(value: string | undefined): boolean {
  const raw = value?.trim();
  if (raw && raw !== 'true' && raw !== 'false') throw new Error('HIVE_SKILLS_REQUIRE_ENROLLED_TARGET must be true or false');
  return raw === 'true';
}

// Suite v4 settings; unset, both keep today's behaviour. A bad value stops the start.
oathweaveAudience(process.env.OATHWEAVE_AUDIENCE);
checkExecutorSettings(process.env);

const adminUsers = new Set((process.env.HIVE_SKILLS_ADMIN_USERS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
if (adminUsers.size === 0) console.warn('HIVE_SKILLS_ADMIN_USERS is empty; no account can administer the registry.');

export const config = {
  host,
  port,
  // No trailing slash: archive links are built as `${publicUrl}/v1/...` and agents compare them exactly.
  publicUrl: publicUrlFrom(process.env.HIVE_SKILLS_PUBLIC_URL, port),
  dataDir,
  databasePath: resolve(dataDir, 'registry.sqlite'),
  sessionSecret: resolveSessionSecret(process.env, host),
  adminUsers,
  pamService: process.env.HIVE_SKILLS_PAM_SERVICE ?? 'hive-skills',
  tlsKeyFile: process.env.HIVE_SKILLS_TLS_KEY_FILE,
  tlsCertFile: process.env.HIVE_SKILLS_TLS_CERT_FILE,
  deployScript: process.env.HIVE_SKILLS_DEPLOY_SCRIPT ?? bundledDeployScript,
  targets: parseTargets(process.env.HIVE_SKILLS_TARGETS),
  /** HiveXUI address; retired UI paths redirect here when set, otherwise serve a stub page. */
  hivexuiUrl: parseHiveXuiUrl(process.env.HIVEXUI_URL),
  /** Reverse proxies whose X-Forwarded-For names the client for the sign-in throttle. */
  trustedProxies: parseTrustedProxies(process.env.HIVE_SKILLS_TRUSTED_PROXIES),
  /** Publisher Ed25519 keys release signatures are checked against, by key id. */
  publisherKeys,
  /** Refuse release uploads without a valid publisher signature. */
  requireSignedReleases,
  /** Revocation authority Ed25519 keys signed revocation lists are checked against, by key id. */
  revocationKeys,
  /** The registry's transparency log signing key (PKCS#8 PEM), created on first use when missing. */
  transparencyKeyFile: resolve(process.env.HIVE_SKILLS_TRANSPARENCY_KEY_FILE?.trim() || resolve(dataDir, 'transparency-log-key.pem')),
  /**
   * Opt-in: the agent manifest and release archives are served only to an enrolled target (its
   * archives limited to the skills it is assigned) or a registry administrator. Off by default,
   * when promoted releases are public.
   */
  requireEnrolledTarget: parseRequireEnrolledTarget(process.env.HIVE_SKILLS_REQUIRE_ENROLLED_TARGET),
  /** Opt-in canary promotion and rollback (src/rollout.ts). */
  rollout: parseRolloutPolicyEnv(process.env),
  /** push (default): the worker calls Magnus. pull: Magnus leases work from this registry. */
  executorMode: parseExecutorMode(process.env.HIVE_SKILLS_EXECUTOR_MODE),
} as const;

export const requireProductionSecrets = (): void => {
  if (process.env.NODE_ENV === 'production' && (!config.tlsKeyFile || !config.tlsCertFile)) {
    throw new Error('TLS key and certificate file paths are required in production');
  }
};
