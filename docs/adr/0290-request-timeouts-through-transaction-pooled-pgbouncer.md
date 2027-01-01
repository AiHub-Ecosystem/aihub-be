# ADR-0290: Request timeouts through transaction-pooled PgBouncer

- Status: Accepted; real PgBouncer database-lane probe passed in CI run 53005696028
- Date: 2026-12-31
- Approval: Accepted by AIHUB owner in the #2024 decision conversation on 2027-01-01; this records the mechanism, not probe completion or production rollout
- Related: [ADR-0088](0088-prisma-for-control-plane-persistence.md), [ADR-0103](0103-budget-postgresql-connections-on-shared-cluster.md), [#383](https://github.com/AiHub-Ecosystem/aihub-be/issues/383), [#1589](https://github.com/AiHub-Ecosystem/aihub-be/issues/1589), [#2024](https://github.com/AiHub-Ecosystem/aihub-be/issues/2024)

## Context

The direct PostgreSQL pool applies request-path `statement_timeout`,
`lock_timeout`, and `idle_in_transaction_session_timeout` from
`REQUEST_POSTGRES_TIMEOUTS`. Transaction pooling cannot rely on a client
session setting to bound a statement because the PostgreSQL backend may be
reassigned between transactions. The application `query_timeout` only bounds
the caller and cannot stop server work that remains active.

## Decision

Initialize each PgBouncer PostgreSQL backend with the same fixed request
timeouts through the database alias's `connect_query`. Do not send timeout
startup parameters from the transaction-pooled application and do not issue
request-level session `SET` commands. Keep `query_timeout` as the client-side
last-resort bound. Operator pools remain direct and keep their longer limits.

The real database-lane HTTP probe proves the configured values, actual
statement and lock timeout errors, backend recovery, and reuse by a later
borrower. CI also checks the PgBouncer template values against
`REQUEST_POSTGRES_TIMEOUTS`, preserves prepared-statement coverage, and verifies
that transaction-local settings do not survive into the next borrower. If the
probe fails any of these checks, do not complete #2024 or roll out this
mechanism; record a successor ADR selecting an alternative that passes.

## Consequences

Changing request timeout policy requires updating the PgBouncer template and
the application constants together; the CI parity check rejects drift. The
real probe passed in CI run 53005696028. This proves the AIHUB BE slice;
multi-application connection budgets and rollout remain under #1589.
