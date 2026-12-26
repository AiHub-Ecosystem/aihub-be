# Operation suspension runbook

Use the operator CLI to stop one model-metered Operation ID during an incident.
The command writes suspension state and its audit record to the Production
control plane before checking outbound attempt evidence.

## Preview

```text
bun run cli operation:suspend \
  --operation writing.v2.micro-exercises.grade \
  --environment both \
  --actor aihub-ops-alice \
  --reason "provider incident" \
  --target production \
  --dry-run true
```

Review the operation, environment selection, actor, and database target printed
by the preview. The preview confirms the reason was supplied
(`reason_supplied: "true"`) but never prints its text, so a reason containing
sensitive context stays out of the log. The operation must be a model-metered
catalog ID.

## Suspend

```text
bun run cli operation:suspend \
  --operation writing.v2.micro-exercises.grade \
  --environment both \
  --actor aihub-ops-alice \
  --reason "provider incident" \
  --target production
```

The command checks Production and Sandbox runtime databases when `both` is
selected. It polls every 250 ms for at most 360,000 ms. Exit code `0` means
every registered attempt was closed and the writer state revision still
records the suspension. Exit code `3` means state remains suspended but drain
confirmation was unavailable, timed out, or was superseded. Rerun the same
command to reconcile the evidence.

Run the command from the Production app container: the suspension state lives
in the Production control plane, which only Production can write. That CLI
holds only the Production runtime database
([ADR-0244](../adr/0244-sandbox-is-its-own-deployment-secret-realm.md)), so
with `sandbox` or `both` it still suspends the operation in Sandbox, logs
`operator_cli_suspension_runtime_target_unavailable` for Sandbox, and exits
`3` because the Sandbox drain cannot be confirmed from there. Treat that exit
as "suspended, Sandbox drain unverified", not as a failure to suspend.

## Confirming after an ambiguous dispatch failure

A dispatch attempt whose transport failed ambiguously keeps its
`outcome_unknown` provider evidence forever; nobody edits that outcome by
hand. That evidence is separate from whether the attempt can still send.
When the owning invocation finishes with the attempt, it stamps the
attempt's `settled_at` lifecycle time in the same write that records the
outcome. A settled `outcome_unknown` attempt therefore no longer blocks
confirmation: rerunning `operation:suspend` for the same still-current
suspension confirms once every attempt has settled, without deleting
evidence or waiting for retention (#2346).

An attempt with no settlement stamp stays unconfirmed: a live attempt parked
before its send, an owner that crashed before recording settlement, a lost
acknowledgement, and rows written before the settlement stamp existed all
keep blocking confirmation. Elapsed time alone never settles an attempt.
Do not clear such a row by changing its outcome or deleting it; either prove
the owning process stopped through the deployment's process evidence, or
leave the suspension unconfirmed until retention prunes the row.

## Resume

```text
bun run cli operation:resume \
  --operation writing.v2.micro-exercises.grade \
  --environment both \
  --actor aihub-ops-alice \
  --reason "provider recovered" \
  --target production
```

Polling and result reads remain available while an operation is suspended.
Queued Speaking jobs remain queued until the operation resumes or their
existing expiry path settles them.

## Rollback

Keep the suspension gate enabled in every serving slot, draining slot, worker,
and retry path before using this control. Roll back to an image that supports
the gate. If an older image is required, block the affected ingress routes and
stop its corresponding worker and retry sends before rollback.
