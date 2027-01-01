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
  The Vault owner and second custodian keep their corresponding `age` private
  keys in separate password managers. The R2 backup uses their public
  recipients through `VAULT_AGE_RECIPIENT`; either key can decrypt the backup,
  so this provides alternate access, not joint approval. It does not reuse the
  Postgres rehearsal key.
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
After deployment, the `vault-snapshot` host-job metric alerts on a failed or
missing daily run.

The backup configuration file remains mode `0600`. `VAULT_AGE_RECIPIENT` is a
space-separated list of public `age1...` recipients; private keys never go on
the VPS, into R2 credentials, source control, issue comments, or chat. Do not
enable the cron job until the owner and second custodian have supplied their
public recipients and the restricted access register records Shamir custody.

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
3. Wait for the scratch server log messages `post-unseal setup complete` and
   `vault is unsealed`. Use the original cluster's Shamir shares to unseal the
   restored snapshot. Never use the scratch cluster's newly generated shares
   for that step.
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
`vault/` now have 400-day lock and lifecycle retention. The Vault uploader code
is not deployed and its cron entry is intentionally not enabled. The owner
workstation's Cloudflare CLI read the bucket rules and confirmed the `vault/`
prefix is empty; no object download has been tested. The
Vault-specific age recipients, the Cloudflare account recovery path, the
current Shamir share-to-holder mapping, the private access register entry, and
the isolated restore rehearsal remain unverified. The owner-approved target
share distribution is not evidence of current custody. Keep
`PRIVACY_ERASURE_HMAC_KEY` unprovisioned and the Speaking deletion endpoint
disabled until the rehearsal proves the recovery path.
