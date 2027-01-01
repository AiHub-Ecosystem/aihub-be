# Shared Vault recovery

This runbook covers recovery of the AIHUB runtime bundles from the shared
Vault. The snapshot contains the shared Vault's Raft state, not only AIHUB
paths. Keep the encrypted copy and all recovery material restricted to the
Vault custodians.

## Recovery arrangement

- Vault runs with integrated Raft storage and Shamir sealing. Restore requires
  the original cluster's unseal shares and the configured threshold. Store the
  holder roles, threshold, and each holder's independent storage location in
  the restricted access register (#381); do not record share values here.
- The Vault owner approved the AI Speaking service maintainer role as the
  second custodian. The role and its holder's independent key custody must be
  recorded in the restricted access register. Confirm the first custodian role
  there too. Each custodian holds their own `age` private key in their own
  password manager. The R2 backup uses only the custodians' public recipients
  through `VAULT_AGE_RECIPIENT`; it does not reuse the Postgres rehearsal key.
- The expected R2 rules give `vault/` a 400-day object lock and lifecycle
  retention. Record the retrieval owner and an independent location for any
  replacement R2 access credential in the restricted access register; neither
  may depend on the Production VPS or Vault.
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
permissions were restricted to the host account. The code for the R2 uploader
and expected rules is prepared, but those changes are not deployed and the
cron entry is intentionally not enabled. The
Vault-specific age recipient list, the retrieval owner, the Shamir threshold
and holder roles, the private access register entry, and the isolated restore
rehearsal remain unverified. Keep
`PRIVACY_ERASURE_HMAC_KEY` unprovisioned and the Speaking deletion endpoint
disabled until the rehearsal proves the recovery path.
