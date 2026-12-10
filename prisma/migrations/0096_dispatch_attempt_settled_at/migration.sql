-- Send-lifecycle settlement for dispatch attempts (#2346, amends ADR-0221).
--
-- `settled_at` is stamped in the same update that records the provider
-- outcome, once the owning invocation has finished with this attempt and can
-- never initiate another send from it. It is a separate fact from `outcome`:
-- an ambiguous transport failure keeps `outcome_unknown` evidence (ADR-0092)
-- while its settled lifecycle no longer blocks suspension confirmation.
--
-- Compatibility: the column is additive and nullable. The previous release
-- ignores it (its drain count still treats every `outcome_unknown` row as
-- potentially sending, so a rollback stays unconfirmed rather than falsely
-- confirmed), and rows written before this migration keep `settled_at` NULL,
-- so they remain counted until retention instead of silently becoming a zero
-- drain. The existing partial drain index stays valid: the new drain
-- predicate (unsettled row) implies the index predicate. Apply this
-- migration before the release that writes `settled_at`.

ALTER TABLE dispatch_attempts
  ADD COLUMN settled_at timestamptz;
