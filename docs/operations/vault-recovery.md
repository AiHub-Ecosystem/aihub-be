# Shared Vault recovery

This runbook covers recovery of the AIHUB runtime bundles from the shared
Vault. The snapshot contains the shared Vault's Raft state, not only AIHUB
paths. Keep the encrypted copy and all recovery material restricted to the
Vault custodians.

## Recovery arrangement

- Vault runs with integrated Raft storage and Shamir sealing. `vault status`
  confirmed the current threshold is 3-of-5. The owner-approved target
  distribution is two shares to the Vault owner and one each to three other
  custodians. The current share-to-holder mapping is not verified; record the
  holder roles, assigned share indices, and independent storage locations in
  the restricted access register (#381). Do not record share values here or
  rekey until current custody and quorum are verified.
- The Vault owner approved the AI Speaking service maintainer role as the
  second custodian and identified two further custodians. Record the names and
  independent key custody for all holders in the restricted access register.
  The Vault-specific public recipients and private-key custody are not yet
  established. Once configured, each custodian should keep the matching
  private key in their own password manager. The R2 backup uses both public
  recipients through `VAULT_AGE_RECIPIENT`; either key can decrypt it, so this
  provides alternate access, not joint approval. It does not reuse the Postgres
  rehearsal key.
- Live R2 rules now give `vault/` a 400-day object lock and lifecycle
  retention. The prefix was empty after the rules were applied. The Vault
  owner is the primary retrieval owner, using the authenticated Cloudflare CLI
  on the owner workstation, independent of the Production VPS and Vault.
  Record the Cloudflare account recovery path and any replacement credential
  custody in the restricted access register; a secondary retrieval operator
  is not yet identified.
- Targets from the #798 recovery decision are detection within 15 minutes and
  unseal within four hours when enough share holders are reachable. These
  targets are not proven until the access register and a timed rehearsal exist.

## Snapshot and upload

The existing host snapshot job runs daily at 03:00 UTC and writes under
`~/wispace-vault/snapshots/`. The proposed managed
`backup-vault-snapshot.sh` job should be scheduled at 03:20 UTC after the
custodian and Shamir prerequisites below are met. It selects a snapshot no more than one hour old,
checks its gzip stream, encrypts it with the Vault custodian recipients, uploads
it under `vault/`, and compares the R2 ciphertext SHA-256 with the local file.
Once the scheduled entry is enabled, the `vault-snapshot` host-job metric
alerts on a failed or missing daily run.

The 03:20 entry in `ops/host-jobs/aihub.crontab` remains commented until
custodian recipients and Shamir custody are recorded and an isolated restore
rehearsal passes. After recipient setup, an operator can run the uploader once
manually to create the off-host object for that rehearsal; omit `--scheduled`
so the one-off run does not publish scheduled-job metrics. The cron entry passes
`--scheduled`. Enabling it in a later release also registers its expected
90,000-second maximum age with the host-job installer, so monitoring can alert
before the first scheduled success.

The backup configuration file remains mode `0600`. `VAULT_AGE_RECIPIENT` is a
space-separated list of public `age1...` recipients; private keys never go on
the VPS, into R2 credentials, source control, issue comments, or chat. Do not
enable the cron job until the owner and second custodian have supplied their
public recipients, the restricted access register records Shamir custody, and
the isolated restore rehearsal has passed.

## AIHUB bundle recovery

Bundle names and environment scopes match the [Vault bootstrap inventory](../../ops/vault/README.md#kv-paths).
Reissue credentials into the affected realm through its owner; do not copy a
Production value into Sandbox except for the named exceptions in
[ADR-0244](../adr/0244-sandbox-is-its-own-deployment-secret-realm.md). Keep
credential values and contact details out of this runbook. A missing owner
route or unverified recovery step remains an operator action, not a reason to
assume a bundle can be recreated.

| Bundle                             | Re-create or recover                                                                                                                                                                                                                   | Loss if it is unavailable                                                                                                                                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai-speaking`                      | Request a replacement from the AI Speaking service owner and provision it to the same realm. Sandbox copies remain a named exception in ADR-0244. Restore the optional Production erasure token from its provider owner separately.    | Speaking grading is unavailable until the credential is restored; erasure stays disabled while its optional token is missing.                                                                                                          |
| `ai-writing`                       | Request a replacement from the AI Writing service owner and provision it to the same realm. Restore the optional Production erasure token from its provider owner separately.                                                          | Writing grading is unavailable; erasure stays disabled while its optional token is missing.                                                                                                                                            |
| `legacy-content-backend`           | Request a replacement from the backend owner and provision it to the same realm. Sandbox copies remain a named exception in ADR-0244.                                                                                                  | Legacy-backend calls are unavailable. The app feature is optional, but the KV record must exist for the Agent template to render.                                                                                                      |
| `seaweedfs`                        | Ask the object-storage operator to issue a replacement access key and secret for that realm.                                                                                                                                           | Uploads and reads are unavailable until access returns. Losing this credential does not delete the stored objects; object-data recovery is tracked separately by [#386](https://github.com/AiHub-Ecosystem/aihub-be/issues/386).       |
| `resend`                           | Request a replacement API key from Resend and provision it to the same realm.                                                                                                                                                          | Email dispatch is unavailable; durable queued requests remain in PostgreSQL.                                                                                                                                                           |
| `user-access-jwt`                  | Generate and provision a replacement signing key pair with a new key ID.                                                                                                                                                               | Existing access tokens stop verifying, so users must sign in again; account data remains in PostgreSQL.                                                                                                                                |
| `database`                         | Ask the PostgreSQL owner to reissue the required login credentials, then update the realm's connection URLs.                                                                                                                           | Database-backed requests stop until the login works; database contents are stored outside Vault.                                                                                                                                       |
| `database-migration`               | Ask the PostgreSQL owner to reissue the migration login and update its realm-specific URL.                                                                                                                                             | Migrations cannot run until the login is restored; existing database contents are unaffected.                                                                                                                                          |
| `database-pooler`                  | Ask the database and PgBouncer owners to reissue their respective credentials and rebuild the record, then rerender its config and user list together.                                                                                 | Pooler connections fail until PgBouncer and PostgreSQL agree on the credentials; database contents are unaffected.                                                                                                                     |
| `redis`                            | Ask the Redis owner to reissue connection credentials. Regenerate identity-cache HMAC keys only through the reader-first procedure in [Vault runtime secrets](vault-runtime-secrets.md#migration-sequence).                            | Redis state remains outside Vault; until credentials return, its behavior follows the existing outage policy. Replacing an HMAC key makes old signed cache entries misses that rebuild; durable identity records remain in PostgreSQL. |
| `shared/email-limits`              | Reissue its PostgreSQL budget and Redis rate-limit URLs with the respective service owners.                                                                                                                                            | Email budget and send-rate checks cannot reach their backing stores; their counters remain in those stores.                                                                                                                            |
| `sandbox-assertion` (Sandbox only) | Generate a new pair with a new key ID and follow [the overlap procedure](sandbox-provisioning.md#6-rotating-the-sandbox-signing-key): publish both public keys, switch the signer, wait 3,600 seconds, then remove the old public key. | Removing the old public key early invalidates still-live Sandbox assertions; this does not delete durable account data.                                                                                                                |
| `email-outbox`                     | The keyring cannot be recreated. Recover the old keyring from an off-host encrypted Vault snapshot using its `age` custodian key and the matching Shamir material.                                                                     | Queued payloads encrypted under a missing key version cannot be decrypted or delivered. If no usable snapshot exists, the affected payloads are lost.                                                                                  |
| `web-session`                      | Generate a new high-entropy secret and rotate it with the Customer Web BFF using the current/previous overlap in [ADR-0282](../adr/0282-bound-web-session-client-secret-attempts-and-rotate-within-a-tier.md).                         | BFF session calls fail while the secrets do not match; durable session rows remain in PostgreSQL.                                                                                                                                      |
| `auth-mfa`                         | Existing key material cannot be recreated. Recover the prior keyring from the off-host encrypted Vault snapshot; follow the [MFA keyring procedure](vault-runtime-secrets.md#mfa-keyring-rotation) for later rotations.                | TOTP seeds encrypted under a missing key become unreadable. Recovery Codes remain usable; otherwise, users can remove the factor with their password and enroll again.                                                                 |

The `database`, `database-migration`, and `database-pooler` records contain
access material, not database contents. `email-outbox` and `auth-mfa` are the
keyrings whose historical values protect durable data; a newly generated key
does not decrypt old ciphertext. The current snapshot copy has not been
uploaded or restore-tested, so these recovery routes are not yet proven.

## Isolated restore rehearsal

Use the currently deployed Vault version and a disposable scratch host or
container with no network. Do not use the Production Vault address, DNS,
storage volume, network, AppRole, or provider credentials. Verify the scratch
Vault has no route to Production, the shared Vault, or third-party credential
endpoints before restore.

1. Retrieve one object from `vault/` using the custodians' Cloudflare access.
   Decrypt it in a mode-`0700` scratch directory with a custodian's private
   `age` key; keep the plaintext snapshot mode `0600` and delete it after the
   rehearsal.
2. Initialize a fresh scratch Vault with disposable scratch-only seal
   material. Restore the snapshot with `vault operator raft snapshot restore
-force <snapshot>`; the force flag is required for a snapshot from another
   cluster. The restore command returning does not mean recovery is complete.
3. Once the restored server accepts unseal requests, unseal it with the
   original cluster's Shamir shares. Never use the scratch cluster's newly
   generated shares for that step. The restore command returns before the
   background restore completes; wait for the server log messages
   `post-unseal setup complete` and `vault is unsealed` after unsealing.
4. Check that the expected Production bundle paths exist, including the
   non-recreatable `email-outbox`, `user-access-jwt`, and
   `secret/aihub/production/ai-speaking` bundles. Check values only in memory;
   record path/status and equality results, never secret values or unseal
   material.
5. Record the date, elapsed time, Vault version, selected snapshot timestamp,
   bundle-path checks, and evidence that network isolation held. Remove the
   scratch volume and plaintext snapshot after the record is complete.

HashiCorp's [Raft snapshot restore guidance](https://developer.hashicorp.com/vault/docs/sysadmin/snapshots/restore)
requires reachable original unseal/recovery key holders and an isolated test
instance. If the original shares cannot be reached, do not claim a successful
restore; recover individual bundles from their owners and record what cannot
be recreated.

## Current state

The local daily snapshot was observed on the Production VPS and its file
permissions were restricted to the host account. The live R2 rules for
`vault/` have 400-day lock and lifecycle retention. The uploader was deployed
to Production and Sandbox at revision `93a3bc4` on 2027-01-01; its 03:20 cron
entry remains commented. No Vault snapshot has been uploaded, and no object
download has been tested. The owner's Cloudflare CLI last confirmed that the
`vault/` prefix was empty. The approved Vault age recipients and private-key
custody, Cloudflare account recovery path and secondary retrieval operator,
current Shamir share-to-holder mapping, restricted register entry, and isolated
restore rehearsal remain unverified. The owner-approved target share
distribution is not evidence of current custody. Keep `PRIVACY_ERASURE_HMAC_KEY` unprovisioned and the Speaking deletion
endpoint disabled until the rehearsal proves the recovery path. On 2027-01-02
the AI Speaking team reported the deletion route as configured in Production
([#2781](https://github.com/AiHub-Ecosystem/aihub-be/issues/2781)); AIHUB keeps
its `speaking_provider` step off until this key-recovery condition is settled,
the token is delivered, and the owner approves.
