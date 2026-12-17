# Direct browser authorization

The optional suite integration verifies RS256 credentials against explicit
`OATHWEAVE_ISSUER`, `OATHWEAVE_JWKS_URL` and `OATHWEAVE_USERINFO_URL` HTTPS
configuration. Configure all three together; the issuer is the browser issuer
selected in Oathweave, not an inferred native JWT issuer. TLS verification and
online session revocation are mandatory. Tokens have one exact product audience
and a maximum fifteen-minute lifetime. Permissions are not inferred from roles.
Native machine credentials and standalone authentication remain available.

## Token audience

HiveSkills accepts one exact audience on Oathweave user and service tokens: `hiveskills` by
default. `OATHWEAVE_AUDIENCE` changes it. A suite v4 Agent server sets the per-server form
`hiveskills@<serverId>` (for example `hiveskills@lab-agents-1`), so a token issued for another
server's HiveSkills is refused. The value is `hiveskills` or `hiveskills@<serverId>`, where the server ID is lowercase
letters, digits and single dashes (at most 48 characters, starting with a letter, not ending in a
dash). Another product's audience, several audiences, spaces or a URL stop the start. Unset or blank keeps
`hiveskills`, and nothing else changes.

## Service tokens

Service (client-credentials) tokens are accepted by `GET /v1/audit/export`, which
needs the `hiveskills:audit:read` permission, and in pull mode
(`HIVE_SKILLS_EXECUTOR_MODE=pull`) by the Magnus routes `GET /v1/deployments/pending`,
`POST /v1/deployments/{id}/result` and `PUT /v1/targets/{target}/posture`, which need
`hiveskills:deployments:execute`. They need no account link. Oathweave signs
client-credentials tokens with its native issuer unless the client's policy selects the
browser issuer: list those native issuer identifiers (for example its `JWT_ISSUER`) in
the optional comma-separated `OATHWEAVE_NATIVE_ISSUERS`. A native issuer is accepted
for service tokens only, never for user tokens.

`HIVESKILLS_OATHWEAVE_IDENTITIES_JSON` is a protected JSON array of explicit account links:

```json
[{"issuer":"https://identity.example.com","subject":"example-subject","localId":"existing-product-identity"}]
```

`localId` means existing native username; registry administration also requires membership in HIVE_SKILLS_ADMIN_USERS. Unlinked subjects are denied.
Duplicate issuer/subject links, extra fields, and email-based mappings are rejected.
Do not put live links or credentials in Git. Prepare and review links independently
for each installation before applying configuration. No API request creates a
replacement identity to impersonate a legacy account.

Hive suite installations get this configuration from the suite controller. Before
switching an existing standalone installation from OS-account sign-in, rehearse a
restore and check permissions, native clients and the HiveXUI workflows; a passing
unit suite alone is not enough.

Browser-authorized deployment mutations remain unavailable until Magnus pull
delivery is configured (`HIVE_SKILLS_EXECUTOR_MODE=pull`). The SSH worker is retired.
Registry reads, immutable archives and assignments keep their product-owned APIs.
