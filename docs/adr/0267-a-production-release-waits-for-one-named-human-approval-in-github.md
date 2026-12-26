# ADR-0267: A Production release waits for one named human approval in GitHub

- Status: Accepted; amended 2026-12-25 for #2063 (the approval has its own environment)
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (round 1 Q1-Q8 and round 2 Q1-Q5) for #2063.
- Related issue: [#2063](https://github.com/AiHub-Ecosystem/aihub-be/issues/2063)
- Related: [#1385](https://github.com/AiHub-Ecosystem/aihub-be/issues/1385),
  [#1853](https://github.com/AiHub-Ecosystem/aihub-be/issues/1853),
  [#1799](https://github.com/AiHub-Ecosystem/aihub-be/issues/1799)

## Context

The `production` GitHub environment carries one protection rule, a branch
policy restricting it to `main`. It has no required reviewers and no wait
timer. `.github/workflows/cd.yml` runs after a successful CI `push` run on
`main` and deploys to the VPS with the environment's SSH key, so a push to
`main` that passes CI reaches Production with no person approving the
release. Both jobs, `resolve` and `deploy`, reference the environment, and
the VPS secrets are scoped to it.

A review approves a diff; a release approval is the moment someone decides
this revision goes live now, for example not during a customer's exam window
and not while another incident is open. `AGENTS.md` states that
implementation and release are separate authorizations, so the rule exists
as a convention but nothing in GitHub enforces it.

## Decision

- **The `production` environment requires one approval before its jobs
  start.** Required reviewers are enabled on it.
- **The approver is `@lengocanh2005it`**, the repository maintainer and the
  responder named for every alert. More admins can be added as approvers
  later by environment configuration; that needs no new ADR.
- **Self-approval is allowed** (Prevent self-review stays off). With a single
  approver, preventing it would block every deployment. The value is the
  decision step, not a second pair of eyes.
- **No wait timer.** The approval is the decision point; a timer would only
  delay rollouts and recovery.
- **Administrators keep the bypass ability**, because the incident path must
  not be locked. A bypass is made visible by the environment's deployment
  history, which records the actor and revision, and the runbook requires the
  person who bypassed to record the reason on the incident issue.
- **The approval covers the Sandbox tier too.** One `cd.yml` run deploys
  Production and then Sandbox with the same image, so one approval covers
  both tiers of that run.
- **The `resolve` job no longer references the environment.** It uses no VPS
  secret and touches no host, and a required-reviewer rule gates every job
  that references the environment; keeping it there would demand two
  approvals per run. `environment: production` stays on `deploy`, so the one
  approval sits before any host contact.
- **The incident path does not wait for an approval.** Rollback runs inline in
  an already-approved job or directly on the host through
  `blue-green-host.sh rollback`, never through a new workflow. A deployment
  pending approval still holds the `production-deploy` concurrency group
  (`cancel-in-progress: false`), so the runbook says to cancel or approve it
  before re-running, and to roll back directly on the host in an emergency.
- **Approving an old pending run is safe.** `deploy-target-guard.cjs` refuses
  a target superseded by current `main`, so an old run skips rather than
  deploying an old revision.
- **`docs/operations/deploy-vps.md` describes the approval step**, the
  incident path and the bypass record, so an operator knows why a deployment
  is waiting.

## Amendment for #2063 (2026-12-25)

The reviewer is on a separate `production-release` environment, not on
`production`. A new `approve` job in `cd.yml` references it, runs after
`resolve` has verified the image, and must succeed before `deploy` starts.

The original decision counted only the two jobs in `cd.yml`. Two CI jobs on
`main` also use `production`: `resolve-active-release`, which reads the deployed
revision from the host, and `publish-image`. A reviewer on `production` would
hold every CI run on `main`, and each release would need several approvals.

This replaces three points above; the approver, self-approval, the missing wait
timer, administrator bypass and the Sandbox tier are unchanged:

- `production` keeps its secrets and its `main` branch policy and gets no
  reviewer. `resolve` may keep referencing it.
- `production-release` holds no secrets. The `approve` job fails when the
  environment has no required reviewer, because GitHub creates a missing
  environment without rules.
- A run waiting for approval no longer holds the `production-deploy` concurrency
  group.

The cost: GitHub does not hold the VPS secrets back until the approval. A
workflow change on `main` could use them without it, as before this decision, so
the gate relies on review of `.github/workflows/`.

## Failure this does not cover

The approval checks nothing about the system's state. GitHub does not know
whether an incident is open, whether a customer's exam window is running, or
whether the approver looked at the deployed state. A self-approving sole
approver can approve a release during an incident. That is accepted with one
approver, and the deployment history plus the recorded reason are the only
evidence afterwards.

## Alternatives considered

- **Require a second person for every release.** Rejected for now: the
  repository has one maintainer, and a rule nobody can satisfy is disabled in
  practice.
- **A wait timer instead of an approval.** Rejected: it delays without a
  decision, and delays recovery as well.
- **Forbid administrator bypass.** Rejected: it removes the only path during
  an incident.
- **A separate approval for the Sandbox tier.** Rejected: same revision,
  same run, no additional decision.

## Consequences

- Every Production release now waits for one human action, including a
  same-hour hotfix.
- The incident path is documented and rehearsed instead of assumed.
- A bypass is possible and leaves a deployment-history record; the stated
  reason is a human obligation, not an enforced field.
