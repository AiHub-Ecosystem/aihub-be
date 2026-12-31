# ADR-0288: Avatar and Writing chart backups follow the Postgres recovery window; Speaking audio stays disposable

- Status: Accepted; object implementation and restore rehearsal pending (#386)
- Date: 2026-12-31
- Approval: Accepted by AIHUB owner @lengocanh2005it in the decision conversation for #386 on 2026-12-31. This accepts the retention and recovery policy; implementation, secret provisioning, and Production deployment remain separate.
- Amends: [ADR-0231](0231-durable-cross-store-erasure-recovery.md) — records the object-backup scope and retention that ADR-0231 left to #386
- Related: [ADR-0070](0070-speaking-audio-upload-intent-and-retention.md), [ADR-0198](0198-speaking-audio-publication-and-cleanup-coordinate-through-postgres.md), [ADR-0190](0190-centralized-log-pipeline-with-loki-and-alloy.md), [ADR-0263](0263-restores-re-apply-restrictive-security-acts-from-an-off-database-journal.md), [ADR-0286](0286-backups-write-once-multi-recipient-off-host-rehearsal.md), [#386](https://github.com/AiHub-Ecosystem/aihub-be/issues/386), [#876](https://github.com/AiHub-Ecosystem/aihub-be/issues/876), [AiSpeaking #9](https://github.com/AiHub-Ecosystem/AiSpeaking/issues/9)

## Context

Postgres has hourly off-host backups and a tested restore path. Avatar and
Writing chart objects still live on the shared VPS, so a database restore alone
cannot recover them. Speaking audio already has a 30-day object-retention
deadline, and keeping it in long-lived off-host copies would extend the period
in which personal audio remains recoverable.

Older database and object snapshots can also bring back content after a user
deletion, Avatar replacement, chart revocation, or a Writing chart's original
24-hour expiry. Avatar and published Writing charts are served from storage,
so restoring their bytes to a public bucket before replaying later deletion
decisions could expose content before the application is ready.

## Decision

1. **Speaking audio is disposable after 30 days and is not backed up off-host.**
   Keep the existing 30-day source-store expiry. A VPS loss can lose any
   unexpired audio; this policy gives audio no disaster-recovery RPO. A restore
   must reconcile database references with available objects and settle missing
   audio before affected routes reopen.
2. **Back up Avatar and Writing chart objects off-host.** Use a dedicated
   Cloudflare R2 bucket separate from the Postgres backup bucket. Write an
   encrypted copy hourly with an object Restore point no more than one hour
   old. Encrypt client-side with `age` to multiple recipients, following
   ADR-0286. Each backed-up object must have a manifest digest and enough
   response metadata to verify or reconstruct its serving contract.
3. **Keep the object-copy schedule for 2/30/365 days.** Retain hourly copies
   for 2 days, daily copies for 30 days, and monthly copies for 365 days, in
   line with the Postgres backup schedule. Do not enable R2 Bucket Lock for
   these user-data copies. Lifecycle deletion is asynchronous, so an expired
   copy may remain longer than its configured period; 365 days is not a
   provider-enforced hard upper bound.
4. **Restore behind a release gate.** Restore the database and objects into a
   private quarantine. Keep application traffic and anonymous object reads
   closed until recovery has:
   - stopped or drained upload writers and accounted for outstanding grants and
     in-flight writes;
   - replayed post-snapshot erasures, Avatar removals/replacements, chart
     revocations, and original chart-expiry deadlines from a minimal record
     independent of the restored database and object copies;
   - reconciled both directions between every object and its owning rows;
   - verified object digests, required response metadata, bucket policies,
     signer mappings, and browser-upload rules.

   Speaking audio objects are excluded from this object restore and their
   missing references must be resolved before Speaking traffic reopens.

5. **Deletion exposure is explicit.** An Avatar or chart deleted after an
   object snapshot can remain in an encrypted off-host copy until that copy's
   lifecycle expiry, potentially 365 days plus provider deletion delay. Restore
   must never make the content public again after its deletion, revocation, or
   expiry. If the accepted exposure window is no longer acceptable, reduce
   object-copy retention or replace this design with an erase-aware backup
   format before making that change.
6. **Log retention stays separate.** AIHUB's 30-day maximum for Loki, app,
   Nginx, and deploy-log copies remains governed by ADR-0190. Speaking's
   general API request and host/container logs use the same 30-day maximum;
   existing size limits may expire records sooner. A separate security-audit
   record may use 90 days only when its fields, purpose, access, and reason for
   the longer period are documented. The Speaking implementation owner remains
   unassigned.

## Alternatives considered

- **Back up Speaking audio with the other objects.** Rejected because it
  extends the recoverable lifetime of personal recordings beyond the accepted
  30-day source retention and increases the cross-store erasure surface.
- **Use R2 Bucket Lock for object copies.** Rejected because an immutable
  retention lock would prevent early removal of user-data copies when an
  erasure requires it. The tradeoff is that object copies do not have the same
  write-once guarantee as Postgres backups.
- **Retain every media class for only 30 days.** Rejected because a restore of
  an older database can outlive the Avatar and chart copies and leave valid
  records without their objects.

## Consequences

Avatar and Writing chart objects can be recovered after VPS loss with an
RPO of at most one hour, subject to the hourly backup and its alert. Speaking
audio remains intentionally unrecoverable from off-host copies; a host loss can
remove up to the full 30-day live window.

Encrypted Avatar and chart copies can retain deleted bytes for up to the
configured 365-day lifecycle period plus asynchronous deletion delay. The
restore gate prevents those bytes from becoming public again after an erasure,
revocation, or expiry, but it does not erase old encrypted copies immediately.

This ADR does not provision buckets, change lifecycle configuration, deploy a
Speaking endpoint, or provision a stable HMAC key. #386 remains open until the
backup, cross-store reconciliation, quarantine, and restore rehearsal are
implemented and verified. No named owner or approved off-host recovery route
for `PRIVACY_ERASURE_HMAC_KEY` has been recorded; #364 remains the human-owned
blocker before that key is provisioned.
