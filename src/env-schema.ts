import { commonEnv } from './release/runtime.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { packageRoot } from './paths.js';

/** Safe to call before configuration is loaded; contains no runtime values. */
export function envSchemaDocument(): unknown {
  const { version } = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as { version: string };
  return {
    service: 'skills', package: '@hivemagnus/hive-skills', version, defaultPort: 4030,
    healthPath: '/healthz', consolePath: '/', dependencies: [],
    env: [...commonEnv(),
      { name: 'NODE_ENV', default: 'production', description: 'Runtime environment.' },
      { name: 'HIVE_SKILLS_HOST', default: '127.0.0.1', description: 'Listener bind address.' },
      { name: 'HIVE_SKILLS_PORT', default: '4030', description: 'HTTPS listener port.' },
      { name: 'HIVE_SKILLS_PUBLIC_URL', default: 'https://localhost:4030', description: 'Public HTTPS registry URL used in archive links.' },
      { name: 'HIVE_SKILLS_DATA_DIR', default: './data', description: 'SQLite database and immutable skill archives.' },
      { name: 'HIVE_SKILLS_SESSION_SECRET', required: true, secret: true, generate: 'hex32', description: 'Session signing secret; at least 32 characters.' },
      { name: 'HIVE_SKILLS_ADMIN_USERS', description: 'Comma-separated OS accounts allowed to administer the registry; independent of IAM. Only these accounts can sign in with an OS password.' },
      { name: 'HIVE_SKILLS_PAM_SERVICE', default: 'hive-skills', description: 'Installed PAM policy for OS authentication; use login for a standard Linux policy.' },
      { name: 'HIVE_SKILLS_TLS_KEY_FILE', required: true, description: 'TLS private-key PEM file.' },
      { name: 'HIVE_SKILLS_TLS_CERT_FILE', required: true, description: 'TLS certificate PEM file.' },
      { name: 'HIVE_SKILLS_DEPLOY_SCRIPT', description: 'Optional override for the bundled agent deployment helper.' },
      { name: 'HIVE_SKILLS_MAGNUS_EXECUTOR_JSON', description: 'Optional verified HTTPS executor URL, optional caFile, and oathweave {tokenUrl, clientId, clientSecretFile, audience, scope?} (short-lived client-credentials tokens, preferred), a protected credentialFile (long-lived bearer, deprecated), or both: then the token is used and the file is the fallback when no token can be obtained or Magnus refuses it with 401 or 403. Enables approved Magnus jobs and disables legacy SSH execution.' },
      { name: 'HIVE_SKILLS_EXECUTOR_MODE', default: 'push', description: 'push: the worker sends approved deployments to Magnus (HIVE_SKILLS_MAGNUS_EXECUTOR_JSON), as before. pull (suite v4 Agent servers): HiveSkills never calls Magnus; Magnus leases work from GET /v1/deployments/pending, reports to POST /v1/deployments/:id/result and PUT /v1/targets/:target/posture with an Oathweave service token holding hiveskills:deployments:execute. pull needs the OATHWEAVE_* settings, refuses HIVE_SKILLS_MAGNUS_EXECUTOR_JSON and turns legacy SSH execution off.' },
      { name: 'HIVE_SKILLS_PULL_LEASE_SECONDS', default: '180', description: 'Pull mode only (not read in push mode): how long Magnus holds a pulled deployment, 30-900. An unreported dispatch returns to the queue while its approval holds, and is reconciled (never replayed) after.' },
      { name: 'OATHWEAVE_AUDIENCE', default: 'hiveskills', description: 'The one audience accepted on Oathweave user and service tokens: hiveskills, or hiveskills@<serverId> on a suite v4 Agent server. Anything else, including another product\'s audience, stops the start.' },
      { name: 'HIVE_SKILLS_REGISTRY_ID', description: 'Pull mode: the ID Magnus knows this registry by; Magnus\'s target readiness reports must name it. It defaults to the server ID from OATHWEAVE_AUDIENCE=hiveskills@<serverId>, which is required even when this ID is set.' },
      { name: 'HIVEXUI_URL', description: 'Optional absolute http(s) HiveXUI URL. When set, the retired web UI path / redirects there; otherwise it serves a page pointing to HiveXUI.' },
      { name: 'HIVE_SKILLS_TRUSTED_PROXIES', description: 'Optional comma-separated reverse-proxy IP addresses or CIDR ranges (or loopback, private, linklocal). From these peers the sign-in throttle takes the client address from X-Forwarded-For.' },
      { name: 'HIVE_SKILLS_PUBLISHER_KEYS', description: 'Optional JSON array of publisher keys, [{"keyId","publicKey"}] with base64url raw Ed25519 public keys. Release signatures are verified against them at upload.' },
      { name: 'HIVE_SKILLS_REQUIRE_SIGNED_RELEASES', default: 'false', description: 'When true, refuse release uploads without a valid publisher signature. Needs HIVE_SKILLS_PUBLISHER_KEYS.' },
      { name: 'HIVE_SKILLS_REVOCATION_KEYS', description: 'Optional JSON array of revocation authority keys, [{"keyId","publicKey"}] with base64url raw Ed25519 public keys, separate from the publisher keys. PUT /admin/revocations accepts only lists signed by one of them.' },
      { name: 'HIVE_SKILLS_TRANSPARENCY_KEY_FILE', description: 'Optional path of the Ed25519 PKCS#8 PEM key that signs transparency log entries. Default: transparency-log-key.pem in the data directory, created (mode 0600) on first use.' },
      { name: 'HIVE_SKILLS_REQUIRE_ENROLLED_TARGET', default: 'false', description: 'When true, GET /v1/agent/manifest and release archives are served only to an enrolled target (archives limited to the skills it is assigned) or a registry administrator. Redeploy the Hermes bridge on agent hosts first, so it names its target on downloads. Default: promoted releases are public.' },
      { name: 'HIVE_SKILLS_CANARY_PROMOTE_AFTER', description: 'Optional 1-1000. Once this many distinct canary targets (never fewer than two) have each reported the exact canary release activated for at least ten minutes, promote it to stable. Receipts count only for skills the target is assigned.' },
      { name: 'HIVE_SKILLS_CANARY_AUTO_ROLLBACK', default: 'false', description: 'When true, a canary target reporting restart_failed with the canary release, which that failed activation installed (the receipt\'s changed list), puts canary back on the stable release (or withdraws canary when stable has none). Only for skills the target is assigned.' },
      { name: 'HIVE_SKILLS_TARGETS', description: 'Optional initial deployment targets: name=user@host, comma-separated.' },
    ].map((entry) => ({ required: false, secret: false, ...entry })),
  };
}
