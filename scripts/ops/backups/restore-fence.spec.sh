#!/usr/bin/env bash
# Exercises scripts/ops/backups/restore-fence.sh with stubbed sudo, docker,
# curl, and the host-job installer / backup job: fence writes the marker and
# stops only the running app slots, waive-only steps refuse to record,
# waive requires a reason, and lift refuses on a missing step, inside the
# 960 s wait, and on wrong replication-slot state before it reopens; lift
# takes exactly one post-lift backup while the restored schedule takes no
# catch-up (#2436, #2451). The shared Restore point helper is exercised
# through the guard.
set -uo pipefail
umask 077

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
script="$repository_root/scripts/ops/backups/restore-fence.sh"
test_root="$(mktemp -d)"
trap '[[ -n "${KEEP:-}" ]] || rm -rf -- "$test_root"' EXIT

bin_dir="$test_root/bin"
home_dir="$test_root/home"
app_dir="$test_root/app"
mkdir -p "$bin_dir" "$home_dir" \
  "$app_dir/scripts/ops/host-jobs" "$app_dir/scripts/ops/backups"
chmod 700 "$app_dir"
: >"$app_dir/.env.production"

assert_contains() {
  grep -Fq -- "$2" "$1" || { printf 'expected %s to contain: %s\n' "$1" "$2" >&2; cat "$1" >&2; exit 1; }
}
assert_not_contains() {
  if grep -Fq -- "$2" "$1"; then printf 'expected %s not to contain: %s\n' "$1" "$2" >&2; exit 1; fi
}
expect_failure() {
  local description=$1
  shift
  "$@" >"$test_root/last.out" 2>"$test_root/last.err"
  local code=$?
  [[ "$code" != 0 ]] || { printf 'expected failure: %s\n' "$description" >&2; cat "$test_root/last.out" >&2; exit 1; }
}

cat >"$bin_dir/sudo" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -n ]] && shift
exec "$@"
STUB
cat >"$bin_dir/timeout" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_TIMEOUT_CALLS"
[[ "$1" == --signal=TERM ]] && shift
[[ "${1:-}" == --kill-after=* ]] && shift
[[ "${1:-}" == 120s ]] && shift
exec "$@"
STUB
# docker compose ... ps --status running --services -> fake running services
# docker exec <container> sh -c <script> sh <db> <sql> -> fake slot counts,
# keyed on the SQL like the real cluster-wide pg_replication_slots view.
cat >"$bin_dir/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_DOCKER_CALLS"
if [[ " $* " == *" run "* ]]; then
  stat -c '%a' "$FAKE_MARKER" >"$FAKE_MARKER_MODE_DURING_RUN"
  [[ "${FAKE_DOCKER_RUN_FAIL:-}" != 1 ]] || exit 7
fi
if [[ "$1" == exec ]]; then
  sql="${*: -1}"
  if [[ "$sql" == *pg_database* ]]; then
    printf '%s\n' "${FAKE_PRE_RESTORE_EXISTS:-0}"
  elif [[ "$sql" == *"_pre_restore'"* ]]; then
    printf '%s\n' "${FAKE_SLOTS_PRE_RESTORE:-0}"
  else
    printf '%s\n' "${FAKE_SLOTS_LIVE:-1}"
  fi
  exit 0
fi
if [[ " $* " == *" ps "* ]]; then
  cat "$FAKE_RUNNING_SERVICES"
  exit 0
fi
if [[ " $* " == *" stop "* && -n "${FAKE_STOP_FAIL:-}" ]]; then exit 7; fi
exit 0
STUB
cat >"$bin_dir/curl" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_CURL_CALLS"
[[ -z "${FAKE_CURL_FAIL:-}" ]] || exit 7
printf 'ok\n'
STUB
cat >"$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s AIHUB_BACKUP_POST_RESTORE=%s\n' "$*" "${AIHUB_BACKUP_POST_RESTORE:-}" >>"$FAKE_INSTALLER_CALLS"
STUB
cat >"$app_dir/scripts/ops/backups/backup-postgres.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_BACKUP_CALLS"
# Like the real script: a cron run that loses the lock is skipped (exit 0),
# while an operator mode waits and then fails with 75. The stub is always
# busy when FAKE_BACKUP_BUSY is set, so only the mode decides the outcome.
if [[ -n "${FAKE_BACKUP_BUSY:-}" ]]; then
  case "${1:-}" in
    repair | acknowledge | catch-up | post-restore)
      printf 'backup lock is held by another run after waiting; retry later\n' >&2
      exit 75
      ;;
    *)
      printf 'backup skipped reason=already_running\n'
      exit 0
      ;;
  esac
fi
STUB
cat >"$app_dir/scripts/ops/backups/ship-security-journal.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_JOURNAL_CALLS"
grep -q 'stop app app-sandbox' "$FAKE_DOCKER_CALLS" || exit 9
if ! grep -q '^writers_stopped_epoch=' "$FAKE_MARKER" || ! grep -q '^writers_stopped_time=' "$FAKE_MARKER"; then
  printf 'flush_before_writers_stopped\n' >>"$FAKE_JOURNAL_ORDER"
  exit 10
fi
if ! grep -q '^security_journal_flush=failed$' "$FAKE_MARKER" || \
  ! grep -q '^security_journal_flush_warning=acts from about the last minute may be missing$' "$FAKE_MARKER"; then
  printf 'flush_started_without_interruption_warning\n' >>"$FAKE_JOURNAL_ORDER"
  exit 11
fi
cp "$FAKE_MARKER" "$FAKE_JOURNAL_MARKER_SNAPSHOT"
printf 'flush_after_writers_stopped\n' >>"$FAKE_JOURNAL_ORDER"
[[ "${FAKE_JOURNAL_FLUSH_FAIL:-}" != 1 ]]
STUB
chmod 755 "$bin_dir"/* "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" \
  "$app_dir/scripts/ops/backups/backup-postgres.sh" \
  "$app_dir/scripts/ops/backups/ship-security-journal.sh"

cat >"$test_root/running-services" <<'SERVICES'
app
app-sandbox
vault-agent
aihub-postgres
SERVICES

# Pin the clock so the 960 s wait and the measured windows are deterministic.
pin_now='2026-12-16T06:10:00Z'
pin_epoch="$(date -u -d "$pin_now" +%s)"

run_fence() {
  PATH="$bin_dir:$PATH" HOME="$home_dir" APP_DIR="$app_dir" \
    AIHUB_RESTORE_NOW="$pin_now" \
    AIHUB_RESTORE_LOG="$test_root/restore.log" \
    FAKE_DOCKER_CALLS="$test_root/docker.calls" \
    FAKE_CURL_CALLS="$test_root/curl.calls" \
    FAKE_INSTALLER_CALLS="$test_root/installer.calls" \
    FAKE_BACKUP_CALLS="$test_root/backup.calls" \
    FAKE_JOURNAL_CALLS="$test_root/journal.calls" \
    FAKE_JOURNAL_ORDER="$test_root/journal.order" \
    FAKE_JOURNAL_MARKER_SNAPSHOT="$test_root/journal.marker.snapshot" \
    FAKE_TIMEOUT_CALLS="$test_root/timeout.calls" \
    FAKE_MARKER="$marker" \
    FAKE_MARKER_MODE_DURING_RUN="$test_root/marker.mode" \
    FAKE_DOCKER_RUN_FAIL="${FAKE_DOCKER_RUN_FAIL:-}" \
    FAKE_RUNNING_SERVICES="$test_root/running-services" \
    bash "$script" "$@"
}
marker="$app_dir/.aihub-restore-fence"
assert_marker_mode() {
  local expected=$1 actual
  actual="$(stat -c '%a' "$marker")"
  [[ "$actual" == "$expected" ]] || {
    printf 'expected fence marker mode %s, got %s\n' "$expected" "$actual" >&2
    exit 1
  }
}
: >"$test_root/docker.calls"; : >"$test_root/curl.calls"
: >"$test_root/installer.calls"; : >"$test_root/backup.calls"
: >"$test_root/restore.log"

# The shared Restore point helper parses the dump object stamp (#2436).
source "$repository_root/scripts/ops/backups/restore-point.sh"
expected_epoch="$(date -u -d '2026-12-16T05:47:00Z' +%s)"
[[ "$(aihub_restore_point_epoch 'aihub_sandbox-20261216T054700Z.dump.age')" == "$expected_epoch" ]] || {
  echo 'restore point epoch mismatch' >&2; exit 1;
}
[[ "$(aihub_restore_point_iso "$expected_epoch")" == '2026-12-16T05:47:00Z' ]] || {
  echo 'restore point iso mismatch' >&2; exit 1;
}
if aihub_restore_point_epoch 'no-stamp-here.dump.age' >/dev/null 2>&1; then
  echo 'restore point helper accepted an object without a stamp' >&2; exit 1
fi

# No marker yet: status is informational, record and lift refuse.
run_fence status >"$test_root/last.out" 2>&1
assert_contains "$test_root/last.out" 'no restore fence'
expect_failure 'record without a fence' \
  run_fence record session-token-reset
assert_contains "$test_root/last.err" 'no restore fence'
expect_failure 'lift without a fence' run_fence lift

# Fence: marker written, schedule suspended, only running app slots stopped.
FAKE_JOURNAL_FLUSH_FAIL=1 run_fence fence >"$test_root/last.out" 2>&1 || { cat "$test_root/last.out" >&2; exit 1; }
[[ -s "$marker" ]] || { echo 'fence wrote no marker' >&2; exit 1; }
assert_marker_mode 600
assert_contains "$marker" 'services=app app-sandbox'
assert_contains "$marker" 'writers_stopped_epoch='
assert_contains "$test_root/installer.calls" 'suspend'
assert_contains "$test_root/docker.calls" ' stop app app-sandbox'
assert_contains "$test_root/journal.calls" 'flush'
assert_contains "$test_root/journal.order" 'flush_after_writers_stopped'
assert_not_contains "$test_root/journal.order" 'flush_before_writers_stopped'
assert_contains "$test_root/journal.marker.snapshot" 'writers_stopped_time='
assert_contains "$test_root/journal.marker.snapshot" 'writers_stopped_epoch='
assert_contains "$test_root/journal.marker.snapshot" 'security_journal_flush=failed'
assert_contains "$test_root/journal.marker.snapshot" 'security_journal_flush_warning=acts from about the last minute may be missing'
assert_contains "$test_root/timeout.calls" '--signal=TERM --kill-after=70s 120s bash '
assert_contains "$marker" 'security_journal_flush=failed'
assert_contains "$marker" 'security_journal_flush_warning=acts from about the last minute may be missing'
assert_contains "$test_root/restore.log" 'security_journal_flush=failed possible_missing=last_minute'
assert_contains "$test_root/last.out" 'acts from about the last minute may be missing'
assert_not_contains "$test_root/docker.calls" 'vault-agent'
assert_not_contains "$test_root/docker.calls" 'aihub-postgres'
expect_failure 'fence twice' run_fence fence
assert_contains "$test_root/last.err" 'already'

# The evidence one-off gets read access only while it runs; the held marker
# returns to its private mode even when the command succeeds.
run_fence evidence-run ops-evidence scripts/cli/cli.mjs restore:evidence \
  --check true --actor ops-alice >"$test_root/last.out" 2>&1 || {
  cat "$test_root/last.out" >&2
  exit 1
}
assert_contains "$test_root/marker.mode" '604'
assert_marker_mode 600
expect_failure 'guarded recovery run rejects an app service' \
  run_fence evidence-run app scripts/cli/cli.mjs billing:statement --close
assert_contains "$test_root/last.err" 'ops-evidence|ops-evidence-sandbox'
FAKE_DOCKER_RUN_FAIL=1 expect_failure 'evidence run command failure' \
  run_fence evidence-run ops-evidence scripts/cli/cli.mjs restore:evidence --check true
assert_contains "$test_root/marker.mode" '604'
assert_marker_mode 600

# Status names the recorded services and every missing step.
run_fence status >"$test_root/last.out" 2>&1
assert_contains "$test_root/last.out" 'services=app app-sandbox'
assert_contains "$test_root/last.out" 'security_journal_flush=failed'
assert_contains "$test_root/last.out" 'warning=acts from about the last minute may be missing'
assert_contains "$test_root/last.out" 'step session-token-reset: missing'
assert_contains "$test_root/last.out" 'step restore-evidence: missing'

# Baseline capture and restore evidence need an explicit command-availability
# declaration; shipped journal replay records without that declaration.
expect_failure 'record restore-evidence' run_fence record restore-evidence
assert_contains "$test_root/last.err" 'waive'
expect_failure 'record baseline-capture' run_fence record baseline-capture
expect_failure 'record unknown step' run_fence record no-such-step
assert_contains "$test_root/last.err" 'unknown'
expect_failure 'waive without a reason' run_fence waive session-token-reset
assert_contains "$test_root/last.err" 'reason'

run_fence waive restore-evidence --reason 'restore:evidence ships in #2440' \
  >"$test_root/last.out" 2>&1 || { cat "$test_root/last.out" >&2; exit 1; }
assert_contains "$marker" 'step.restore-evidence.status=waived'
assert_contains "$marker" 'step.restore-evidence.reason=restore:evidence ships in #2440'
assert_contains "$test_root/restore.log" 'waived step=restore-evidence'
assert_contains "$test_root/restore.log" 'restore:evidence ships in #2440'
assert_marker_mode 600
run_fence evidence-run ops-evidence-sandbox scripts/cli/cli.mjs restore:evidence \
  --check true --actor ops-alice >"$test_root/last.out" 2>&1 || {
  cat "$test_root/last.out" >&2
  exit 1
}
assert_contains "$test_root/marker.mode" '604'
assert_marker_mode 600

run_fence record session-token-reset >/dev/null 2>&1 || exit 1
run_fence record closed-account-reerase >/dev/null 2>&1 || exit 1
run_fence record identity-cache-purge >/dev/null 2>&1 || exit 1
run_fence record restore-validate-swap --restore-point 20261216T054700Z \
  >/dev/null 2>&1 || exit 1
run_fence record email-restore-recover >/dev/null 2>&1 || exit 1
assert_contains "$marker" 'step.email-restore-recover.status=recorded'
assert_contains "$marker" 'restore_point=2026-12-16T05:47:00Z'
run_fence status >"$test_root/last.out" 2>&1
assert_contains "$test_root/last.out" 'step session-token-reset: recorded'
assert_contains "$test_root/last.out" 'step restore-evidence: waived'
# email-restore-recover sits directly after restore-validate-swap in the
# mandatory checklist order (#2439).
grep -A1 -F 'step restore-validate-swap: recorded' "$test_root/last.out" | \
  grep -Fq 'step email-restore-recover: recorded' || {
  echo 'email-restore-recover does not follow restore-validate-swap in status' >&2
  cat "$test_root/last.out" >&2
  exit 1
}

# Lift refuses inside the 960 s User Access JWT wait (900 s + 60 s skew):
# the writers stopped less than 960 s before the pinned clock.
sed -i \
  -e "s/^writers_stopped_epoch=.*/writers_stopped_epoch=$((pin_epoch - 500))/" \
  -e "s/^writers_stopped_time=.*/writers_stopped_time=$(date -u -d "@$((pin_epoch - 500))" +%FT%TZ)/" "$marker"
: >"$test_root/docker.calls"
expect_failure 'lift inside 960s' run_fence lift
assert_contains "$test_root/last.err" '960'
assert_not_contains "$test_root/docker.calls" ' start '
[[ -e "$marker" ]] || { echo 'a refused lift removed the marker' >&2; exit 1; }

# Pretend the writers stopped after the Restore point and long before lift,
# so the measured loss window and the 960 s wait are both satisfied.
writers_epoch=$((pin_epoch - 1000))
writers_iso="$(date -u -d "@$writers_epoch" +%FT%TZ)"
sed -i \
  -e "s/^writers_stopped_epoch=.*/writers_stopped_epoch=$writers_epoch/" \
  -e "s/^writers_stopped_time=.*/writers_stopped_time=$writers_iso/" "$marker"

# Lift refuses while mandatory steps are missing.
: >"$test_root/docker.calls"
expect_failure 'lift with missing steps' run_fence lift
assert_contains "$test_root/last.err" 'baseline-capture'
assert_not_contains "$test_root/docker.calls" ' start '

run_fence waive baseline-capture --reason 'restore:evidence ships in #2440' >/dev/null 2>&1 || exit 1
expect_failure 'lift with restore-reapply missing' run_fence lift
assert_contains "$test_root/last.err" 'restore-reapply'
run_fence record restore-reapply >"$test_root/last.out" 2>&1 || {
  cat "$test_root/last.out" >&2
  exit 1
}
assert_contains "$marker" 'step.restore-reapply.status=recorded'

# Lift refuses while a live database lacks its replication slot.
export FAKE_SLOTS_LIVE=0
expect_failure 'lift with wrong slot state' run_fence lift
unset FAKE_SLOTS_LIVE
assert_contains "$test_root/last.err" 'replication slot'

# Lift also refuses while a kept pre-restore database still holds a slot
# (User Story 27); pg_replication_slots is cluster-wide, so the check must
# filter by the database it asks about.
export FAKE_PRE_RESTORE_EXISTS=1 FAKE_SLOTS_PRE_RESTORE=1
expect_failure 'lift with a slot on the kept database' run_fence lift
unset FAKE_PRE_RESTORE_EXISTS FAKE_SLOTS_PRE_RESTORE
assert_contains "$test_root/last.err" 'pre-restore'

# Once a waive-only step's command ships, the operator can record it.
export AIHUB_RESTORE_COMMANDS_AVAILABLE=restore-evidence
run_fence record restore-evidence >"$test_root/last.out" 2>&1 || \
  { cat "$test_root/last.out" >&2; exit 1; }
unset AIHUB_RESTORE_COMMANDS_AVAILABLE
assert_contains "$marker" 'step.restore-evidence.status=recorded'
# Restore it to waived for the final lift assertions.
sed -i 's/^step.restore-evidence.status=recorded/step.restore-evidence.status=waived/' "$marker"

# If health never comes up, lift stops the services it started and keeps
# the marker: no writer may run behind a fence operators still believe holds.
: >"$test_root/docker.calls"
export FAKE_CURL_FAIL=1 AIHUB_RESTORE_HEALTH_TIMEOUT_SECONDS=1
expect_failure 'lift with unhealthy service' run_fence lift
unset FAKE_CURL_FAIL AIHUB_RESTORE_HEALTH_TIMEOUT_SECONDS
assert_contains "$test_root/docker.calls" ' stop app app-sandbox'
[[ -e "$marker" ]] || { echo 'unhealthy lift removed the marker' >&2; exit 1; }

# A complete lift starts exactly the recorded services, waits for health,
# removes the marker, restores the schedule, backs up exactly once (the
# restored schedule itself takes no catch-up), and logs the measured loss
# window and downtime.
: >"$test_root/docker.calls"; : >"$test_root/curl.calls"
: >"$test_root/installer.calls"; : >"$test_root/backup.calls"
export FAKE_SLOTS_LIVE=1 FAKE_SLOTS_PRE_RESTORE=0 FAKE_PRE_RESTORE_EXISTS=1
run_fence lift >"$test_root/last.out" 2>&1 || { cat "$test_root/last.out" >&2; exit 1; }
unset FAKE_SLOTS_LIVE FAKE_SLOTS_PRE_RESTORE FAKE_PRE_RESTORE_EXISTS
assert_contains "$test_root/docker.calls" ' start app app-sandbox'
assert_contains "$test_root/curl.calls" '/health'
[[ ! -e "$marker" ]] || { echo 'a successful lift kept the marker' >&2; exit 1; }
assert_contains "$test_root/installer.calls" 'restore'
[[ "$(wc -l <"$test_root/backup.calls")" == 1 ]] || {
  echo 'lift must run exactly one backup' >&2; cat "$test_root/backup.calls" >&2; exit 1;
}
# The installer is told it restores after a restore, so it skips its catch-up.
assert_contains "$test_root/installer.calls" 'restore AIHUB_BACKUP_POST_RESTORE=1'
assert_contains "$test_root/restore.log" 'restore_point=2026-12-16T05:47:00Z'
assert_contains "$test_root/restore.log" 'loss_window_seconds=380'
grep -Eq 'downtime_seconds=[0-9]+' "$test_root/restore.log" || {
  echo 'lift log has no downtime' >&2; cat "$test_root/restore.log" >&2; exit 1;
}
assert_contains "$test_root/restore.log" 'waived_steps=baseline-capture restore-evidence'
# Downtime is measured at lift-time, after the health wait, not when it began.
downtime=$(grep -o 'downtime_seconds=[0-9]*' "$test_root/restore.log" | tail -n 1 | cut -d= -f2)
[[ "$downtime" == "$((pin_epoch - writers_epoch))" ]] || {
  echo "downtime=$downtime, expected $((pin_epoch - writers_epoch))" >&2; exit 1;
}

# A successful flush is recorded too, and runs only after the app slots stop.
: >"$test_root/docker.calls"; : >"$test_root/journal.order"
run_fence fence >"$test_root/last.out" 2>&1 || { cat "$test_root/last.out" >&2; exit 1; }
assert_contains "$marker" 'security_journal_flush=success'
assert_contains "$test_root/restore.log" 'security_journal_flush=success'
assert_contains "$test_root/journal.order" 'flush_after_writers_stopped'
assert_not_contains "$test_root/journal.order" 'flush_before_writers_stopped'
assert_contains "$test_root/journal.marker.snapshot" 'security_journal_flush=failed'
assert_contains "$test_root/journal.marker.snapshot" 'writers_stopped_epoch='
rm -f "$marker"

# A failed stop undoes the host-job suspension too: no half-fenced host.
: >"$test_root/installer.calls"
export FAKE_STOP_FAIL=1
expect_failure 'fence with failed slot stop' run_fence fence
unset FAKE_STOP_FAIL
assert_contains "$test_root/installer.calls" 'suspend'
assert_contains "$test_root/installer.calls" 'restore'
[[ ! -e "$marker" ]] || { echo 'failed fence kept the marker' >&2; exit 1; }

# A held backup lock must not let lift claim "backup taken": the operator mode
# fails instead of silently skipping (#2451 review S1).
: >"$test_root/backup.calls"
run_fence fence >/dev/null 2>&1 || exit 1
sed -i -e "s/^writers_stopped_epoch=.*/writers_stopped_epoch=$writers_epoch/" \
  -e "s/^writers_stopped_time=.*/writers_stopped_time=$writers_iso/" "$marker"
for step in session-token-reset closed-account-reerase identity-cache-purge; do
  run_fence record "$step" >/dev/null 2>&1 || exit 1
done
for step in baseline-capture restore-evidence; do
  run_fence waive "$step" --reason 'covered elsewhere' >/dev/null 2>&1 || exit 1
done
run_fence record restore-validate-swap --restore-point 20261216T054700Z >/dev/null 2>&1 || exit 1
run_fence record email-restore-recover >/dev/null 2>&1 || exit 1
expect_failure 'lift with missing restore-reapply' run_fence lift
assert_contains "$test_root/last.err" 'restore-reapply'
run_fence record restore-reapply >"$test_root/last.out" 2>&1 || {
  cat "$test_root/last.out" >&2
  exit 1
}
assert_contains "$marker" 'step.restore-reapply.status=recorded'
export FAKE_BACKUP_BUSY=1 FAKE_SLOTS_LIVE=1 FAKE_SLOTS_PRE_RESTORE=0 FAKE_PRE_RESTORE_EXISTS=1
expect_failure 'lift with a held backup lock' run_fence lift
unset FAKE_BACKUP_BUSY FAKE_SLOTS_LIVE FAKE_SLOTS_PRE_RESTORE FAKE_PRE_RESTORE_EXISTS
assert_contains "$test_root/last.err" 'post-lift backup failed'

printf 'restore fence test passed: fence, status, record, waive, lift refusals, measured lift, one post-lift backup, restore point helper\n'
