// Oathweave resource authentication through the shared suite verifier; Apache-2.0.
import {
  createOathweaveVerifier,
  OathweaveError,
  type OathweaveVerifierOptions,
} from '@hivemagnus/hive-common/oathweave';

/** HiveSkills' resource audience when the `OATHWEAVE_AUDIENCE` setting is unset. */
export const OATHWEAVE_AUDIENCE = 'hiveskills';

/**
 * HiveSkills' own audience: `hiveskills`, or `hiveskills@<serverId>` on a suite v4 Agent server. The
 * server ID follows HiveCommon's link-kit rule (lowercase letters, digits and single dashes, at most
 * 48 characters, starting with a letter, not ending in a dash). Another product's name is refused,
 * so a typo cannot make HiveSkills accept tokens issued for another product.
 */
const OATHWEAVE_AUDIENCE_PATTERN = /^hiveskills(?:@((?!.*--)[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?))?$/;

/**
 * `OATHWEAVE_AUDIENCE`: the one audience accepted on Oathweave user and service tokens. Unset (or
 * blank) keeps `hiveskills`; a suite v4 Agent server sets `hiveskills@<serverId>`. Anything else
 * (another product, several audiences, spaces, a URL) stops the start.
 */
export function oathweaveAudience(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return OATHWEAVE_AUDIENCE;
  const value = raw.trim();
  if (!OATHWEAVE_AUDIENCE_PATTERN.test(value))
    throw new Error('OATHWEAVE_AUDIENCE must be hiveskills or hiveskills@<serverId>');
  return value;
}

/** The server ID of a per-server audience (`hiveskills@<serverId>`), or undefined for `hiveskills`. */
export function audienceServerId(audience: string): string | undefined {
  return OATHWEAVE_AUDIENCE_PATTERN.exec(audience)?.[1];
}

export interface OathweaveOptions {
  issuer: string;
  jwksUrl: string;
  userinfoUrl: string;
  audience: string;
  /** Oathweave native issuer identifiers (e.g. its JWT issuer name) accepted for service tokens only. */
  nativeIssuers?: readonly string[];
}
/** A verified Oathweave client-credentials (service) principal. */
export interface OathweaveService {
  subject: string;
  issuer: string;
  clientId: string;
  permissions: string[];
}
export interface OathweaveIdentity {
  subject: string;
  issuer: string;
  sessionId: string;
  roles: string[];
  permissions: string[];
  displayName: string;
  /** Epoch seconds of the last interactive sign-in, when the token carries `auth_time`. */
  authTime?: number;
}

/**
 * Resource JWT validation plus online session revocation. Failure is closed.
 *
 * The shared verifier is configured to keep this registry's historical rules: no clock
 * tolerance, a userinfo check on every request (no session cache), user principals only,
 * and a mandatory `roles` array and camel-case `clientId` claim.
 */
export function createIdentityVerifier(
  options: OathweaveOptions,
  overrides: Pick<OathweaveVerifierOptions, 'keys' | 'fetch' | 'now'> = {},
) {
  const agentServer = audienceServerId(options.audience);
  const verifier = createOathweaveVerifier({
    issuer: options.issuer,
    audience: options.audience,
    jwksUrl: options.jwksUrl,
    userinfoUrl: options.userinfoUrl,
    ...(options.nativeIssuers?.length ? { nativeIssuers: options.nativeIssuers } : {}),
    accept: 'user',
    clockToleranceSec: 0,
    sessionCacheTtlMs: 0,
    ...overrides,
  });
  const verifyUser = async (token: string): Promise<OathweaveIdentity> => {
    const principal = await verifier.verifyUser(token);
    // The shared verifier treats an absent `roles` claim as no roles and also accepts
    // RFC 9068 `client_id`; this registry has always required both claims as issued.
    if (!Array.isArray(principal.claims.roles) || typeof principal.claims.clientId !== 'string')
      throw new OathweaveError('invalid_claims');
    if (agentServer && principal.claims['hive_installation'] !== agentServer)
      throw new OathweaveError('invalid_claims');
    return {
      subject: principal.subject,
      issuer: principal.issuer,
      sessionId: principal.sessionId,
      permissions: [...principal.permissions],
      roles: [...principal.roles],
      displayName: principal.displayName,
      ...(principal.authTime === undefined ? {} : { authTime: principal.authTime }),
    };
  };
  /**
   * Client-credentials tokens only. A validly signed user token fails with the
   * `wrong_principal_kind` reason, so callers can fall back to the user path.
   */
  const verifyService = async (token: string): Promise<OathweaveService> => {
    const principal = await verifier.verifyService(token);
    return { subject: principal.subject, issuer: principal.issuer, clientId: principal.clientId, permissions: [...principal.permissions] };
  };
  return Object.assign(verifyUser, { verifyService });
}

/** Comma-separated `OATHWEAVE_NATIVE_ISSUERS`; empty when unset. */
export const nativeIssuersFromEnv = (value: string | undefined): string[] =>
  (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);

let verifier: ReturnType<typeof createIdentityVerifier> | undefined;
export function configuredOathweaveVerifier() {
  if (
    !process.env.OATHWEAVE_ISSUER &&
    !process.env.OATHWEAVE_JWKS_URL &&
    !process.env.OATHWEAVE_USERINFO_URL
  )
    return undefined;
  if (!verifier) {
    if (
      !process.env.OATHWEAVE_ISSUER ||
      !process.env.OATHWEAVE_JWKS_URL ||
      !process.env.OATHWEAVE_USERINFO_URL
    )
      throw new Error('Oathweave configuration is incomplete');
    verifier = createIdentityVerifier({
      issuer: process.env.OATHWEAVE_ISSUER,
      jwksUrl: process.env.OATHWEAVE_JWKS_URL,
      userinfoUrl: process.env.OATHWEAVE_USERINFO_URL,
      audience: oathweaveAudience(process.env.OATHWEAVE_AUDIENCE),
      nativeIssuers: nativeIssuersFromEnv(process.env.OATHWEAVE_NATIVE_ISSUERS),
    });
  }
  return verifier;
}
