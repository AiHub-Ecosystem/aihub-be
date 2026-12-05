# ADR-0233: Rotate the MFA keyring by re-sealing factors, and keep Recovery Codes usable when a seed is unreadable

- Status: Accepted; implemented (#859); merging waits on AiHub-Frontend#132
- Date: 2026-12-05
- Related issue: [#859](https://github.com/AiHub-Ecosystem/aihub-be/issues/859)
- Amends: [ADR-0087](0087-totp-second-factor.md), which keeps prior key IDs while factors reference them and defines no way to end those references

## Context

Each TOTP factor stores its ciphertext and the ID of the `auth-mfa` key that sealed it. Nothing re-seals a factor, so an old key can never be retired. The keyring is read at start, so instances can hold different keyrings during a rollout. An unreadable ciphertext surfaces as `500 INTERNAL_ERROR`, and because login decrypts the seed before it looks at the submitted code, it also blocks Recovery Codes, which do not depend on the keyring.

## Decision

**Re-seal the stored seed directly; no envelope encryption.** A per-factor data key would still need a write per factor when the wrapping key changes, and adds schema. Re-sealing replaces the key ID and ciphertext only if both still hold the values that were read, so a removed or replaced factor is never overwritten.

**Re-sealing is an Operator command, not a background job.** `mfa:reseal --target <key-id>` refuses a target other than the current key, covers pending and enabled factors in bounded batches, is safe to repeat, skips and counts unreadable rows with a non-zero exit, and writes a summary log but no audit table. Both it and `mfa:key-status` require `--deployment production|sandbox` to confirm the selected runtime database, leaving `--target` for the key ID. `mfa:key-status` reports references per key ID and marks IDs the loaded keyring lacks. Each instance logs its current and loaded key IDs at start; the runbook confirms them on every tier before the current ID is switched.

**An unreadable seed is an operational failure, not a wrong code.** Login, enrollment confirmation, factor removal by TOTP, account closure, and Recovery Code regeneration answer `503 AUTH_MFA_UNAVAILABLE`, `retryable: true`, without consuming credential limits. A valid Recovery Code still signs in, single-use as before. Clients must recognize the code before the server emits it.

**No boot gate.** A missing key affects only the factors that reference it; refusing to start would turn that into an outage for every account.

**A retired key is kept for 365 days.** A key leaves the keyring only when `mfa:key-status` reports no reference in both the Production and Sandbox databases and 365 days, the longest PostgreSQL backup retention, have passed since the last reference ended. A compromised key is removed without waiting for that hold, but never while it is `current_key_id`: the replacement is distributed and made current first, then references are re-sealed or the affected factors are allowed to fail closed. Factors restored from an older backup under a compromised key are treated as invalid.

**Re-sealing is not compromise recovery.** It preserves the seed. A possibly exposed seed requires the affected factor to be invalidated and enrolled again, under the incident runbook. Tooling for that is a separate decision.

## Consequences

- Retiring a key too early shows up only when an affected person signs in, unless the Operator runs `mfa:key-status` first.
- The keyring accumulates up to a year of retired keys.
- A TOTP-shaped code against an unreadable seed gets the 503; the holder must use a Recovery Code or remove the factor with their password, which needs no decryption.
