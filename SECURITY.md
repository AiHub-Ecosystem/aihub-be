# Security Policy

## Reporting a vulnerability

Report suspected vulnerabilities privately through GitHub's **Report a
vulnerability** flow:

<https://github.com/AiHub-Ecosystem/aihub-be/security/advisories/new>

Do not open a public issue, discussion, or pull request for a suspected
vulnerability. Public disclosure before a fix is available puts deployed
Organizations and their end users at risk.

Include, where you can:

- the affected Public API route or operation, its major version, and the
  deployed revision;
- the impact and the preconditions an attacker needs;
- a minimal reproduction;
- timestamps in UTC and any relevant request ID.

Do not include live API keys, Signed User Assertions, User Access JWTs,
downstream credentials, or raw request bodies. Redact them before submitting.

## Scope

Reports about these surfaces are in scope:

- API-key authentication and scope enforcement;
- Signed User Assertions, JWKS validation, and end-user identity resolution;
- User Access JWTs, DPoP proofs, refresh sessions, and Web Sessions;
- tenant isolation, Organization membership, and Safe Authorization Denials;
- metering, quota, idempotency, and billing evidence;
- downstream dispatch, host configuration, and operator tooling under `ops/`.

## Triage

Reports are classified with the labels in
[`docs/agents/triage-labels.md`](docs/agents/triage-labels.md). A P0 report
blocks release to real customers: an exploitable issue, data loss, incorrect
billing, or a failure that cannot be detected or recovered. Security fixes
follow the release and rollback rules in
[`docs/operations/deploy-vps.md`](docs/operations/deploy-vps.md).

## Supported versions

Security fixes go to the revision currently deployed to Production. Only the
newest supported Public API major receives new security-related behavior; older
supported majors receive fixes that do not change their published contract.
The supported majors and their sunset dates are listed in
[`CHANGELOG.md`](CHANGELOG.md) and the generated API reference.
