#!/usr/bin/env bash
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
real_flock="$(command -v flock || true)"
real_timeout="$(command -v timeout || true)"
test_root="$(mktemp -d)"
trap 'rm -rf -- "$test_root"' EXIT

assert_contains() {
  local file=$1 value=$2
  grep -Fq -- "$value" "$file" || {
    printf 'expected %s to contain: %s\n' "$file" "$value" >&2
    exit 1
  }
}

assert_not_contains() {
  local file=$1 value=$2
  if grep -Fq -- "$value" "$file"; then
    printf 'expected %s not to contain: %s\n' "$file" "$value" >&2
    exit 1
  fi
}

# Two jobs that start in the same minute race for the host lock, and the loser
# is deferred rather than retried. This catches a shared start minute only; a
# long job still defers a later one, which the runbook's overlap policy covers.
assert_no_shared_start_minute() {
  awk '
    function expand(field, lo, hi, out,   parts, n, i, p, r, step, a, b, v) {
      n = split(field, parts, ",")
      for (i = 1; i <= n; i++) {
        p = parts[i]; step = 1
        if (index(p, "/")) { split(p, r, "/"); p = r[1]; step = r[2] + 0 }
        if (p == "*") { a = lo; b = hi }
        else if (index(p, "-")) { split(p, r, "-"); a = r[1] + 0; b = r[2] + 0 }
        else { a = p + 0; b = step > 1 ? hi : a }
        for (v = a; v <= b; v += step) out[v] = 1
      }
    }
    /^#/ || NF == 0 { next }
    # The watchdog runs every minute and never takes the host lock.
    /container-watchdog\.sh/ { next }
    # The Security journal has its own lock and intentionally runs each minute.
    /ship-security-journal\.sh/ { next }
    {
      if ($3 != "*" || $4 != "*" || $5 != "*") {
        printf "unsupported day field in schedule: %s\n", $0 > "/dev/stderr"
        bad = 1
        next
      }
      split("", minutes); split("", hours)
      expand($1, 0, 59, minutes)
      expand($2, 0, 23, hours)
      for (h in hours) for (m in minutes) {
        key = sprintf("%02d:%02d", h, m)
        if (key in owner) {
          printf "%s and %s both start at %s\n", owner[key], $7, key > "/dev/stderr"
          bad = 1
        } else owner[key] = $7
      }
    }
    END { exit bad }
  ' "$1"
}

assert_no_shared_start_minute "$repository_root/ops/host-jobs/aihub.crontab"
assert_contains "$repository_root/ops/host-jobs/aihub.crontab" \
  "# 20 3 * * * '@AIHUB_APP_DIR@/scripts/ops/backups/backup-vault-snapshot.sh' --scheduled"
printf '30 2 * * * x prune\n*/15 * * * * x chart-upload-sweep\n' \
  >"$test_root/colliding.crontab"
if assert_no_shared_start_minute "$test_root/colliding.crontab" \
  2>"$test_root/colliding.err"; then
  printf 'expected a shared start minute to be refused\n' >&2
  exit 1
fi
assert_contains "$test_root/colliding.err" 'prune and chart-upload-sweep both start at 02:30'

app_dir="$test_root/app"
bin_dir="$test_root/bin"
home_dir="$test_root/home"
mkdir -p "$app_dir/scripts/ops/host-jobs" "$app_dir/scripts/ops/blue-green" \
  "$app_dir/scripts/ops/logs" \
  "$app_dir/ops/host-jobs" \
  "$app_dir/.aihub-host-jobs-candidate" "$bin_dir" "$home_dir"
cp "$repository_root/scripts/ops/host-jobs/host-scheduled-job.sh" \
  "$app_dir/.aihub-host-jobs-candidate/host-scheduled-job.sh"
cp "$repository_root/scripts/ops/host-jobs/host-scheduled-job.sh" \
  "$app_dir/scripts/ops/host-jobs/"
cp "$repository_root/scripts/ops/host-jobs/restore-fence-guard.sh" \
  "$app_dir/scripts/ops/host-jobs/"
cp "$repository_root/scripts/ops/host-jobs/restore-fence-guard.sh" \
  "$app_dir/.aihub-host-jobs-candidate/"
cp "$repository_root/scripts/ops/logs/prune-deploy-log-snapshots.sh" \
  "$app_dir/scripts/ops/logs/"
cp "$repository_root/scripts/ops/host-jobs/install-host-jobs.sh" \
  "$app_dir/scripts/ops/host-jobs/"
cp "$repository_root/scripts/ops/host-jobs/finish-host-jobs.sh" \
  "$app_dir/scripts/ops/host-jobs/"
cp "$repository_root/ops/host-jobs/aihub.crontab" \
  "$app_dir/.aihub-host-jobs-candidate/aihub.crontab"
mkdir -p "$app_dir/scripts/ops/backups"
chmod 755 "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" \
  "$app_dir/scripts/ops/logs/prune-deploy-log-snapshots.sh" \
  "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" \
  "$app_dir/scripts/ops/host-jobs/finish-host-jobs.sh"

# The backup catch-up after an install or restore (#2451): it receives the
# post-restore marker only from the Restore fence's lift, and its failure is
# reported without undoing the committed schedule.
cat >"$app_dir/scripts/ops/backups/backup-postgres.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s %s\n' "$*" "${AIHUB_BACKUP_POST_RESTORE:-}" >>"$FAKE_BACKUP_CALLS"
[[ -z "${FAKE_BACKUP_FAIL:-}" ]] || exit 1
STUB
chmod 755 "$app_dir/scripts/ops/backups/backup-postgres.sh"
export FAKE_BACKUP_CALLS="$test_root/backup-calls"
: >"$FAKE_BACKUP_CALLS"

cat >"$app_dir/scripts/ops/blue-green/blue-green-host.sh" <<'STUB'
#!/usr/bin/env bash
printf 'production active_slot=b sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa service=app-slot-b\n'
printf 'sandbox active_slot=a sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa service=app-sandbox\n'
STUB
chmod 755 "$app_dir/scripts/ops/blue-green/blue-green-host.sh"

cat >"$bin_dir/sudo" <<'STUB'
#!/usr/bin/env bash
[[ "${1:-}" == -n ]] && shift
exec "$@"
STUB
chmod 755 "$bin_dir/sudo"

cat >"$bin_dir/flock" <<'STUB'
#!/usr/bin/env bash
[[ "${1:-}" == -n && ( "${2:-}" == 9 || "${2:-}" == 7 ) ]] || exit 99
[[ "${FAKE_FLOCK_BUSY:-false}" == true ]] && exit 1
[[ "${1:-}" == -n && "${2:-}" == 7 && "${FAKE_HOST_FLOCK_BUSY:-false}" == true ]] && exit 1
if [[ -n "${REAL_FLOCK:-}" ]]; then
  exec "$REAL_FLOCK" "$@"
fi
exit 0
STUB
chmod 755 "$bin_dir/flock"

cat >"$bin_dir/timeout" <<'STUB'
#!/usr/bin/env bash
args=("$@")
for ((index = 0; index < ${#args[@]}; index += 1)); do
  if [[ "${args[index]}" =~ ^([0-9]+)s$ &&
    "${FAKE_CLAMP_TIMEOUTS:-false}" == true &&
    "${BASH_REMATCH[1]}" -gt 30 ]]; then
    args[index]=0.5s
    break
  fi
done
exec "$REAL_TIMEOUT" "${args[@]}"
STUB
chmod 755 "$bin_dir/timeout"

cat >"$bin_dir/docker" <<'STUB'
#!/usr/bin/env bash
service= timeout_seconds=
while (($#)); do
  if [[ "$1" == exec ]]; then
    shift
    while (($#)); do
      case "$1" in
        -T) shift ;;
        *) break ;;
      esac
    done
    service=${1:-unknown}
    shift
    break
  fi
  shift
done
# Rollback also uses inspect and compose stop outside wrapper dispatch.
[[ -n "$service" ]] || exit 0
command_args=("$@")
for ((index = 0; index < ${#command_args[@]}; index += 1)); do
  if [[ "${command_args[index]}" == --timeout-seconds ]]; then
    timeout_seconds=${command_args[index + 1]:-}
    break
  fi
done
printf '%s timeout=%s %s\n' "$service" "$timeout_seconds" "${command_args[*]}" >>"$FAKE_DOCKER_CALLS"
call_count="$(wc -l <"$FAKE_DOCKER_CALLS")"
if [[ "${FAKE_EXPECT_SUSPENDED_CRON:-false}" == true ]] &&
  grep -Eq '^(# BEGIN AIHUB MANAGED JOBS$|.*host-scheduled-job\.sh)' "$FAKE_CRONTAB_FILE"; then
  printf 'managed AIHUB schedule was activated before wrapper smoke\n' >&2
  exit 97
fi
if [[ "${FAKE_DOCKER_BLOCK_SERVICE:-}" == "$service" ]]; then
  : >"$FAKE_DOCKER_BLOCK_STARTED"
  while [[ ! -e "$FAKE_DOCKER_BLOCK_RELEASE" ]]; do sleep 0.05; done
fi
if [[ "${FAKE_DOCKER_HANG_SERVICE:-}" == "$service" ]]; then
  exec sleep 30
fi
if [[ "${FAKE_DOCKER_FAIL_ONCE_SERVICE:-}" == "$service" &&
  ! -e "${FAKE_DOCKER_FAIL_ONCE_FILE:-}" ]]; then
  : >"$FAKE_DOCKER_FAIL_ONCE_FILE"
  printf 'transient failure\n' >&2
  exit 7
fi
if [[ -n "${FAKE_DOCKER_STDOUT_FILE:-}" && "$service" == app-slot-b ]]; then
  cat "$FAKE_DOCKER_STDOUT_FILE"
  [[ "${FAKE_DOCKER_STDOUT_EXIT:-0}" == 0 ]] || printf 'usage prune stopped\n' >&2
  exit "${FAKE_DOCKER_STDOUT_EXIT:-0}"
fi
if [[ "${FAKE_DOCKER_FAIL_SERVICE:-}" == "$service" ]] ||
  { [[ -n "${FAKE_DOCKER_FAIL_AFTER_CALLS:-}" ]] &&
    ((call_count > FAKE_DOCKER_FAIL_AFTER_CALLS)); }; then
  printf 'partial stdout must not be the failure detail\n'
  for ((i = 1; i <= 60; i += 1)); do printf 'diagnostic-%02d\n' "$i" >&2; done
  exit 7
fi
if [[ -n "${FAKE_DOCKER_ATTENTION_COMMAND:-}" &&
  " ${command_args[*]} " == *" ${FAKE_DOCKER_ATTENTION_COMMAND} "* ]]; then
  case "$FAKE_DOCKER_ATTENTION_COMMAND" in
    usage:report) printf '{"event":"usage_report_summary","status":"alert"}\n' ;;
    quota:reconcile) printf '{"event":"quota_reconcile_summary","status":"attention"}\n' ;;
  esac
  exit 0
fi
printf 'intermediate output\nsummary service=%s\n' "$service"
STUB
chmod 755 "$bin_dir/docker"

export PATH="$bin_dir:$PATH"
export HOME="$home_dir"
export AIHUB_HOST_JOB_LOG="$test_root/job.log"
export FAKE_DOCKER_CALLS="$test_root/docker-calls.log"
export REAL_FLOCK="$real_flock"
export REAL_TIMEOUT="$real_timeout"

set +e
FAKE_DOCKER_FAIL_SERVICE=app-slot-b bash \
  "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
  >"$test_root/run.out" 2>&1
run_status=$?
set -e
[[ "$run_status" == 1 ]]
assert_contains "$FAKE_DOCKER_CALLS" app-slot-b
assert_contains "$FAKE_DOCKER_CALLS" app-sandbox
assert_contains "$AIHUB_HOST_JOB_LOG" 'diagnostic-11'
assert_contains "$AIHUB_HOST_JOB_LOG" 'diagnostic-60'
assert_not_contains "$AIHUB_HOST_JOB_LOG" 'diagnostic-10'
assert_not_contains "$AIHUB_HOST_JOB_LOG" 'partial stdout must not be the failure detail'
assert_not_contains "$AIHUB_HOST_JOB_LOG" 'intermediate output'
assert_contains "$home_dir/.aihub-host-job-metrics/quota-failure.prom" \
  'aihub_host_job_last_failure_timestamp_seconds{task="quota"} '
[[ ! -e "$home_dir/.aihub-host-job-metrics/quota-success.prom" ]]
assert_contains "$AIHUB_HOST_JOB_LOG" 'quota sandbox service=app-sandbox exit=0 summary service=app-sandbox'

: >"$FAKE_DOCKER_CALLS"
: >"$AIHUB_HOST_JOB_LOG"
set +e
FAKE_CLAMP_TIMEOUTS=true FAKE_DOCKER_HANG_SERVICE=app-slot-b bash \
  "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
  >"$test_root/timeout.out" 2>&1
run_status=$?
set -e
[[ "$run_status" == 1 ]]
assert_contains "$FAKE_DOCKER_CALLS" 'app-slot-b timeout=900'
assert_contains "$FAKE_DOCKER_CALLS" 'app-sandbox timeout=900'
assert_contains "$AIHUB_HOST_JOB_LOG" 'quota production service=app-slot-b exit=124'
assert_contains "$AIHUB_HOST_JOB_LOG" \
  'scheduled command exceeded its 900s deadline or Docker exec grace'
assert_contains "$AIHUB_HOST_JOB_LOG" 'quota sandbox service=app-sandbox exit=0 summary service=app-sandbox'

# A manual rerun of an older window says nothing about the schedule.
rm -f "$home_dir/.aihub-host-job-metrics"/report-*.prom
: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" report \
  --from 2026-09-20T12:00:00.000Z --to 2026-09-20T13:00:00.000Z \
  >"$test_root/report.out" 2>&1
assert_contains "$FAKE_DOCKER_CALLS" \
  'usage:report --from 2026-09-20T12:00:00.000Z --to 2026-09-20T13:00:00.000Z'
[[ ! -e "$home_dir/.aihub-host-job-metrics/report-success.prom" ]]

# A healthy scheduled report records a healthy run; a report with findings
# records attention instead, while keeping the wrapper process successful.
: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" report \
  >"$test_root/report-healthy.out" 2>&1
[[ -e "$home_dir/.aihub-host-job-metrics/report-success.prom" ]]
[[ ! -e "$home_dir/.aihub-host-job-metrics/report-attention.prom" ]]

rm -f "$home_dir/.aihub-host-job-metrics"/report-*.prom
: >"$FAKE_DOCKER_CALLS"
FAKE_DOCKER_ATTENTION_COMMAND=usage:report \
  APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" report \
  >"$test_root/report-attention.out" 2>&1
assert_contains "$home_dir/.aihub-host-job-metrics/report-attention.prom" \
  'aihub_host_job_last_attention_timestamp_seconds{task="report"} '
[[ ! -e "$home_dir/.aihub-host-job-metrics/report-success.prom" ]]
assert_contains "$AIHUB_HOST_JOB_LOG" 'report production service=app-slot-b outcome=attention'

rm -f "$home_dir/.aihub-host-job-metrics"/quota-*.prom
: >"$FAKE_DOCKER_CALLS"
FAKE_DOCKER_ATTENTION_COMMAND=quota:reconcile \
  APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
  >"$test_root/quota-attention.out" 2>&1
assert_contains "$home_dir/.aihub-host-job-metrics/quota-attention.prom" \
  'aihub_host_job_last_attention_timestamp_seconds{task="quota"} '
[[ ! -e "$home_dir/.aihub-host-job-metrics/quota-success.prom" ]]

: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
  --month 2026-09 >"$test_root/quota-month.out" 2>&1
assert_contains "$FAKE_DOCKER_CALLS" 'quota:reconcile --target production --month 2026-09'
assert_contains "$FAKE_DOCKER_CALLS" 'quota:reconcile --target sandbox --month 2026-09'

: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
  --month 2026-09 --dry-run true >"$test_root/quota-dry-run.out" 2>&1
assert_contains "$FAKE_DOCKER_CALLS" \
  'quota:reconcile --target production --month 2026-09 --dry-run true'
assert_contains "$FAKE_DOCKER_CALLS" \
  'quota:reconcile --target sandbox --month 2026-09 --dry-run true'

: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" prune \
  --dry-run true >"$test_root/prune-dry-run.out" 2>&1
assert_not_contains "$test_root/prune-dry-run.out" 'deploy_log_snapshots='
assert_contains "$FAKE_DOCKER_CALLS" 'usage:prune --target production --dry-run true'
assert_contains "$FAKE_DOCKER_CALLS" 'usage:prune --target sandbox --dry-run true'

# A prune reports each phase on its own line (#892). The log keeps the summary
# of every phase, whatever the exit code, and nothing else from stdout.
usage_done='{"event":"usage_prune_completed","completed_at":"2026-12-24T02:30:04.000Z","cutoff":"2025-11-24T02:30:00.000Z","cutoff_source":"database","batch_size":1000,"batches":2,"deleted":1001,"dispatch_attempts_deleted":7,"undelivered_responses_deleted":3,"status":"completed"}'
usage_failed='{"event":"usage_prune_failed","failed_at":"2026-12-24T02:30:04.000Z","cutoff":"2025-11-24T02:30:00.000Z","batch_size":1000,"batches":1,"deleted":1000,"dispatch_attempts_deleted":0,"undelivered_responses_deleted":0,"status":"failed","error_code":"DATABASE_FAILURE"}'
audit_done='{"event":"writing_chart_revocation_audit_prune_completed","started_at":"2026-12-24T02:30:04.000Z","completed_at":"2026-12-24T02:30:05.000Z","cutoff":"2024-12-24T02:30:04.000Z","cutoff_source":"database","batch_size":1000,"batches":1,"deleted":2,"status":"completed"}'
audit_failed='{"event":"writing_chart_revocation_audit_prune_failed","failed_at":"2026-12-24T02:30:05.000Z","status":"failed","error_code":"DATABASE_FAILURE"}'

run_prune_with_stdout() {
  local code=$1 expected_status=$2 run_status
  shift 2
  printf '%s\n' "$@" >"$test_root/prune-stdout"
  : >"$AIHUB_HOST_JOB_LOG"
  : >"$FAKE_DOCKER_CALLS"
  rm -f "$home_dir/.aihub-host-job-metrics"/prune-*.prom
  set +e
  FAKE_DOCKER_STDOUT_FILE="$test_root/prune-stdout" FAKE_DOCKER_STDOUT_EXIT="$code" \
    bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" prune \
    >"$test_root/prune.out" 2>&1
  run_status=$?
  set -e
  [[ "$run_status" == "$expected_status" ]]
  # Sandbox runs whatever Production did.
  assert_contains "$AIHUB_HOST_JOB_LOG" 'prune sandbox service=app-sandbox exit=0'
}

run_prune_with_stdout 0 0 '{"event":"usage_prune_started"}' "$usage_done" "$audit_done"
assert_contains "$AIHUB_HOST_JOB_LOG" "prune production service=app-slot-b exit=0 $usage_done"
assert_contains "$AIHUB_HOST_JOB_LOG" "prune production service=app-slot-b exit=0 $audit_done"
assert_not_contains "$AIHUB_HOST_JOB_LOG" 'usage_prune_started'
[[ -e "$home_dir/.aihub-host-job-metrics/prune-success.prom" ]]

run_prune_with_stdout 1 1 "$usage_done" "$audit_failed"
assert_contains "$AIHUB_HOST_JOB_LOG" 'prune production service=app-slot-b exit=1'
assert_contains "$AIHUB_HOST_JOB_LOG" 'prune production stderr: usage prune stopped'
assert_contains "$AIHUB_HOST_JOB_LOG" "prune production summary: $usage_done"
assert_contains "$AIHUB_HOST_JOB_LOG" "prune production summary: $audit_failed"
[[ -e "$home_dir/.aihub-host-job-metrics/prune-failure.prom" ]]
[[ ! -e "$home_dir/.aihub-host-job-metrics/prune-success.prom" ]]

# A later batch failed: the committed progress is kept. Text that is not
# exactly a summary is not, even when it starts or ends like one.
run_prune_with_stdout 1 1 \
  'postgres://private-marker@host failed' \
  "$usage_failed" \
  "private-marker $usage_failed" \
  "${usage_failed%\}},\"detail\":\"private-marker\"}" \
  "${usage_failed/DATABASE_FAILURE/private-marker}"
assert_contains "$AIHUB_HOST_JOB_LOG" "prune production summary: $usage_failed"
assert_not_contains "$AIHUB_HOST_JOB_LOG" 'private-marker'
[[ "$(grep -c 'prune production summary: ' "$AIHUB_HOST_JOB_LOG")" == 1 ]]
rm -f "$home_dir/.aihub-host-job-metrics"/prune-*.prom

: >"$FAKE_DOCKER_CALLS"
: >"$AIHUB_HOST_JOB_LOG"
set +e
FAKE_FLOCK_BUSY=true bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
  >"$test_root/overlap.out" 2>&1
run_status=$?
set -e
[[ "$run_status" == 0 ]]
[[ ! -s "$FAKE_DOCKER_CALLS" ]]
assert_contains "$AIHUB_HOST_JOB_LOG" 'quota skipped reason=already_running'
[[ -e "$home_dir/.aihub-host-job-locks/quota.lock" ]]

set +e
FAKE_HOST_FLOCK_BUSY=true bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" prune \
  >"$test_root/cross-job-overlap.out" 2>&1
run_status=$?
set -e
[[ "$run_status" == 1 ]]
[[ ! -s "$FAKE_DOCKER_CALLS" ]]
assert_contains "$AIHUB_HOST_JOB_LOG" 'prune deferred reason=host_job_active'
# A deferral is a missed run, not a failure.
[[ ! -e "$home_dir/.aihub-host-job-metrics/prune-failure.prom" ]]

if [[ -n "$REAL_FLOCK" ]]; then
  : >"$FAKE_DOCKER_CALLS"
  : >"$AIHUB_HOST_JOB_LOG"
  block_started="$test_root/block-started"
  block_release="$test_root/block-release"
  FAKE_DOCKER_BLOCK_SERVICE=app-slot-b \
    FAKE_DOCKER_BLOCK_STARTED="$block_started" \
    FAKE_DOCKER_BLOCK_RELEASE="$block_release" \
    APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
    >"$test_root/first-overlap.out" 2>&1 &
  first_pid=$!
  for ((attempt = 0; attempt < 100; attempt += 1)); do
    [[ -e "$block_started" ]] && break
    sleep 0.05
  done
  [[ -e "$block_started" ]]
  calls_before_second="$(wc -l <"$FAKE_DOCKER_CALLS")"
  APP_DIR="$app_dir" timeout --signal=TERM --kill-after=1s 2s \
    bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" quota \
    >"$test_root/second-overlap.out" 2>&1
  [[ "$(wc -l <"$FAKE_DOCKER_CALLS")" == "$calls_before_second" ]]
  assert_contains "$AIHUB_HOST_JOB_LOG" 'quota skipped reason=already_running'

  set +e
  APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" prune \
    >"$test_root/second-cross-job.out" 2>&1
  run_status=$?
  set -e
  [[ "$run_status" == 1 ]]
  [[ "$(wc -l <"$FAKE_DOCKER_CALLS")" == "$calls_before_second" ]]
  assert_contains "$AIHUB_HOST_JOB_LOG" 'prune deferred reason=host_job_active'
  : >"$block_release"
  wait "$first_pid"
fi

for job_and_limits in 'quota 900 90000' 'prune 1800 90000' 'report 180 8400' 'ttl-audit 900 90000' 'avatar-sweep 1800 90000' 'chart-upload-sweep 1800 3000' 'speaking-upload-sweep 1800 90000' 'notification-sweep 900 90000' 'registration-sweep 900 90000' 'idempotency-cleanup 900 90000' 'end-user-erase-sweep 1800 3000'; do
  read -r job expected_timeout expected_max_age <<<"$job_and_limits"
  : >"$FAKE_DOCKER_CALLS"
  APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" "$job" \
    >"$test_root/$job.out" 2>&1
  if [[ "$job" == prune ]]; then
    assert_contains "$test_root/$job.out" 'prune deploy_log_snapshots=success'
  fi
  assert_contains "$FAKE_DOCKER_CALLS" "app-slot-b timeout=$expected_timeout"
  assert_contains "$FAKE_DOCKER_CALLS" "app-sandbox timeout=$expected_timeout"
  # The CLI refuses a Production write that does not name its target.
  if [[ "$job" != report && "$job" != ttl-audit ]]; then
    assert_contains "$FAKE_DOCKER_CALLS" ' --target production'
    assert_contains "$FAKE_DOCKER_CALLS" ' --target sandbox'
  fi
  success_file="$home_dir/.aihub-host-job-metrics/$job-success.prom"
  assert_contains "$success_file" "aihub_host_job_last_success_timestamp_seconds{task=\"$job\"} "
  assert_contains "$success_file" "aihub_host_job_max_age_seconds{task=\"$job\"} $expected_max_age"
  [[ "$(stat -c %a "$success_file")" == 644 ]]
done
[[ "$(stat -c %a "$home_dir/.aihub-host-job-metrics")" == 755 ]]
: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" avatar-sweep \
  --dry-run true >"$test_root/avatar-dry-run.out" 2>&1
assert_contains "$FAKE_DOCKER_CALLS" 'avatar:sweep --target production --dry-run true'
assert_contains "$FAKE_DOCKER_CALLS" 'avatar:sweep --target sandbox --dry-run true'
: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" chart-upload-sweep \
  --dry-run true >"$test_root/chart-upload-dry-run.out" 2>&1
assert_contains "$FAKE_DOCKER_CALLS" \
  'writing:chart-upload-sweep --target production --dry-run true'
assert_contains "$FAKE_DOCKER_CALLS" \
  'writing:chart-upload-sweep --target sandbox --dry-run true'
: >"$FAKE_DOCKER_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" speaking-upload-sweep \
  --dry-run true >"$test_root/speaking-upload-dry-run.out" 2>&1
assert_contains "$FAKE_DOCKER_CALLS" \
  'speaking:audio-upload-sweep --target production --dry-run true'
assert_contains "$FAKE_DOCKER_CALLS" \
  'speaking:audio-upload-sweep --target sandbox --dry-run true'

printf 'host wrapper test passed: timeouts, same-job overlap skip, bounded stderr, continued Sandbox run, and job metrics\n'

cat >"$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" <<'STUB'
#!/usr/bin/env bash
printf 'old wrapper must remain active until promotion\n'
STUB
chmod 755 "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh"

cat >"$bin_dir/crontab" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  -l)
    if [[ ${FAKE_CRONTAB_READ_ERROR:-false} == true ]]; then exit 1; fi
    if [[ ! -f "$FAKE_CRONTAB_FILE" ]]; then
      printf 'no crontab for %s\n' "$(id -un)" >&2
      exit 1
    fi
    cat "$FAKE_CRONTAB_FILE"
    if [[ -f ${FAKE_CRONTAB_EDIT:-} ]]; then
      mv "$FAKE_CRONTAB_EDIT" "$FAKE_CRONTAB_FILE"
    fi
    ;;
  -r) rm -f "$FAKE_CRONTAB_FILE" ;;
  *)
    cp "$1" "$FAKE_CRONTAB_FILE"
    if [[ ${FAKE_CRONTAB_APPEND:-false} == true ]]; then
      printf '0 7 * * * concurrent-job\n' >>"$FAKE_CRONTAB_FILE"
    fi
    if [[ "${FAKE_CRONTAB_FAIL_ONCE:-false}" == true && ! -e "$FAKE_CRONTAB_FAIL_FILE" ]]; then
      : >"$FAKE_CRONTAB_FAIL_FILE"
      exit 7
    fi
    ;;
esac
STUB
chmod 755 "$bin_dir/crontab"

cat >"$bin_dir/pgrep" <<'STUB'
#!/usr/bin/env bash
[[ "${1:-}" == -f && "${2:-}" == *host-scheduled-job* ]]
printf '%s\n' "$2" >"$FAKE_PGREP_PATTERN_FILE"
[[ ${FAKE_PGREP_ERROR:-false} != true ]] || exit 2
if [[ -e "${FAKE_BACKUP_ACTIVE_FILE:-}" ]]; then
  active_script=${FAKE_BACKUP_ACTIVE_SCRIPT:-backup-postgres}
  [[ "$2" == *"$active_script"* ]] && exit 0
  exit 1
fi
remaining="$(cat "$FAKE_PGREP_REMAINING_FILE")"
if ((remaining > 0)); then
  printf '%s\n' "$((remaining - 1))" >"$FAKE_PGREP_REMAINING_FILE"
  exit 0
fi
exit 1
STUB
chmod 755 "$bin_dir/pgrep"

export FAKE_CRONTAB_FILE="$test_root/crontab"
export FAKE_PGREP_REMAINING_FILE="$test_root/pgrep-remaining"
export FAKE_PGREP_PATTERN_FILE="$test_root/pgrep-pattern"
# CD suspends legacy AIHUB jobs before the installer smoke runs.
cat >"$FAKE_CRONTAB_FILE" <<'CRON'
0 3 * * * /home/operator/wispace-vault/snapshot.sh
CRON
cp "$FAKE_CRONTAB_FILE" "$test_root/crontab.before"
cat >"$app_dir/ops/host-jobs/aihub.crontab" <<'CRON'
old template must be restored after failed smoke
CRON

assert_contains "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" 'old wrapper must remain active'
: >"$FAKE_DOCKER_CALLS"
set +e
FAKE_DOCKER_FAIL_SERVICE=app-slot-b APP_DIR="$app_dir" \
  bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" >"$test_root/install-failed.out" 2>&1
install_status=$?
set -e
[[ "$install_status" == 1 ]]
assert_contains "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" 'old wrapper must remain active'
assert_contains "$app_dir/ops/host-jobs/aihub.crontab" 'old template must be restored'
cmp -s "$test_root/crontab.before" "$FAKE_CRONTAB_FILE"
assert_not_contains "$FAKE_CRONTAB_FILE" 'host-scheduled-job.sh'
assert_not_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB MANAGED JOBS'
assert_contains "$test_root/install-failed.out" 'candidate scheduled-job smoke failed before wrapper promotion'
assert_not_contains "$test_root/install-failed.out" 'restoring previous state'
[[ "$(grep -c '^app-slot-b ' "$FAKE_DOCKER_CALLS")" == 3 ]]
[[ "$(grep -c '^app-sandbox ' "$FAKE_DOCKER_CALLS")" == 3 ]]

# A transient candidate report failure is retried before wrapper promotion.
: >"$FAKE_DOCKER_CALLS"
set +e
FAKE_DOCKER_FAIL_ONCE_SERVICE=app-slot-b \
  FAKE_DOCKER_FAIL_ONCE_FILE="$test_root/report-failure-once" APP_DIR="$app_dir" \
  bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" \
  >"$test_root/install-smoke-retried.out" 2>&1
install_status=$?
set -e
[[ "$install_status" == 0 ]]
[[ -e "$test_root/report-failure-once" ]]
assert_contains "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" 'CONTAINER_CLI'
assert_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB MANAGED JOBS'
[[ "$(grep -c '^app-slot-b ' "$FAKE_DOCKER_CALLS")" == 3 ]]

# Restore initial fixture state for the persistent post-promotion failure case.
cat >"$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" <<'STUB'
#!/usr/bin/env bash
printf 'old wrapper must remain active until promotion\n'
STUB
chmod 755 "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh"
cat >"$app_dir/ops/host-jobs/aihub.crontab" <<'CRON'
old template must be restored after failed smoke
CRON
cp "$test_root/crontab.before" "$FAKE_CRONTAB_FILE"
: >"$FAKE_DOCKER_CALLS"

docker_call_count="$(wc -l <"$FAKE_DOCKER_CALLS")"
fail_after_calls=$((docker_call_count + 2))
set +e
FAKE_EXPECT_SUSPENDED_CRON=true FAKE_DOCKER_FAIL_AFTER_CALLS="$fail_after_calls" APP_DIR="$app_dir" \
  bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" \
  >"$test_root/install-smoke-failed.out" 2>&1
install_status=$?
set -e
[[ "$install_status" == 1 ]]
assert_contains "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" 'old wrapper must remain active'
assert_contains "$app_dir/ops/host-jobs/aihub.crontab" 'old template must be restored'
cmp -s "$test_root/crontab.before" "$FAKE_CRONTAB_FILE"
assert_contains "$test_root/install-smoke-failed.out" 'installed scheduled-job smoke failed'
assert_contains "$test_root/install-smoke-failed.out" 'scheduled host job activation failed; restoring the suspended state'
assert_not_contains "$test_root/install-smoke-failed.out" 'managed AIHUB schedule was activated before wrapper smoke'

set +e
FAKE_CRONTAB_FAIL_ONCE=true FAKE_CRONTAB_FAIL_FILE="$test_root/crontab-fail-once" \
  APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" \
  >"$test_root/install-crontab-failed.out" 2>&1
install_status=$?
set -e
[[ "$install_status" == 7 ]]
assert_contains "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" 'old wrapper must remain active'
assert_contains "$app_dir/ops/host-jobs/aihub.crontab" 'old template must be restored'
cmp -s "$test_root/crontab.before" "$FAKE_CRONTAB_FILE"
assert_contains "$test_root/install-crontab-failed.out" 'scheduled host job activation failed; restoring the suspended state'
assert_not_contains "$test_root/install-crontab-failed.out" 'scheduled host job rollback failed'

FAKE_EXPECT_SUSPENDED_CRON=true APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh"
assert_contains "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" 'CONTAINER_CLI'
assert_contains "$app_dir/ops/host-jobs/aihub.crontab" 'BEGIN AIHUB MANAGED JOBS'
# A successful install asks the backup for one catch-up, which decides
# freshness itself under the backup lock.
: >"$FAKE_BACKUP_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh"
assert_contains "$FAKE_CRONTAB_FILE" '/home/operator/wispace-vault/snapshot.sh'
assert_contains "$FAKE_CRONTAB_FILE" "host-scheduled-job.sh' avatar-sweep"
assert_contains "$FAKE_CRONTAB_FILE" "host-scheduled-job.sh' chart-upload-sweep"
assert_contains "$FAKE_CRONTAB_FILE" "host-scheduled-job.sh' speaking-upload-sweep"
assert_contains "$FAKE_CRONTAB_FILE" "host-scheduled-job.sh' notification-sweep"
assert_contains "$FAKE_CRONTAB_FILE" "host-scheduled-job.sh' registration-sweep"
assert_contains "$FAKE_CRONTAB_FILE" "host-scheduled-job.sh' idempotency-cleanup"
assert_contains "$FAKE_CRONTAB_FILE" "host-scheduled-job.sh' end-user-erase-sweep"
assert_contains "$FAKE_CRONTAB_FILE" \
  "# 20 3 * * * '$app_dir/scripts/ops/backups/backup-vault-snapshot.sh' --scheduled"
assert_not_contains "$FAKE_CRONTAB_FILE" 'aihub-ops-job.sh'
assert_not_contains "$FAKE_CRONTAB_FILE" 'aihub-avatar-sweep.sh'
[[ "$(grep -c '^# BEGIN AIHUB MANAGED JOBS$' "$FAKE_CRONTAB_FILE")" == 1 ]]
[[ "$(grep -c 'host-scheduled-job.sh' "$FAKE_CRONTAB_FILE")" == 11 ]]
# A second install keeps one separator line instead of adding another.
[[ "$(grep -c '^$' "$FAKE_CRONTAB_FILE")" == 1 ]]
assert_contains "$FAKE_BACKUP_CALLS" 'catch-up '
assert_not_contains "$FAKE_BACKUP_CALLS" 'catch-up 1'

expected_metrics="$home_dir/.aihub-host-job-metrics/host-jobs-expected.prom"
assert_contains "$expected_metrics" 'aihub_host_job_expected_since_timestamp_seconds{task="quota"} '
assert_contains "$expected_metrics" 'aihub_host_job_expected_max_age_seconds{task="quota"} 90000'
assert_not_contains "$expected_metrics" 'task="vault-snapshot"'
sed -i '/^# 20 3 \* \* \* .*backup-vault-snapshot\.sh/s/^# //' \
  "$app_dir/.aihub-host-jobs-candidate/aihub.crontab"
assert_no_shared_start_minute "$app_dir/.aihub-host-jobs-candidate/aihub.crontab"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh"
assert_contains "$FAKE_CRONTAB_FILE" \
  "20 3 * * * '$app_dir/scripts/ops/backups/backup-vault-snapshot.sh' --scheduled"
assert_contains "$expected_metrics" \
  'aihub_host_job_expected_since_timestamp_seconds{task="vault-snapshot"} '
assert_contains "$expected_metrics" \
  'aihub_host_job_expected_max_age_seconds{task="vault-snapshot"} 90000'
sed -i '/^20 3 \* \* \* .*backup-vault-snapshot\.sh/s/^/# /' \
  "$app_dir/.aihub-host-jobs-candidate/aihub.crontab"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh"
if grep -Eq '^20 3 \* \* \* .*backup-vault-snapshot\.sh' "$FAKE_CRONTAB_FILE"; then
  fail_test 'disabled candidate Vault schedule remained active'
fi
assert_not_contains "$expected_metrics" 'task="vault-snapshot"'
sed -i 's/aihub_host_job_expected_since_timestamp_seconds{task="quota"} .*/aihub_host_job_expected_since_timestamp_seconds{task="quota"} 1234567890/' "$expected_metrics"
cp "$FAKE_DOCKER_CALLS" "$test_root/docker-calls-before-expectation-reinstall"
cp "$FAKE_BACKUP_CALLS" "$test_root/backup-calls-before-expectation-reinstall"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh"
assert_contains "$expected_metrics" 'aihub_host_job_expected_since_timestamp_seconds{task="quota"} 1234567890'
cp "$test_root/docker-calls-before-expectation-reinstall" "$FAKE_DOCKER_CALLS"
cp "$test_root/backup-calls-before-expectation-reinstall" "$FAKE_BACKUP_CALLS"

# A stale catch-up that fails is reported while the schedule stays installed.
: >"$FAKE_BACKUP_CALLS"
set +e
FAKE_BACKUP_FAIL=1 APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" \
  >"$test_root/install-catch-up-failed.out" 2>&1
install_status=$?
set -e
[[ "$install_status" == 0 ]]
assert_contains "$test_root/install-catch-up-failed.out" 'backup catch-up failed'
assert_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB MANAGED JOBS'

cp "$FAKE_CRONTAB_FILE" "$test_root/crontab.before-suspend"
printf '1\n' >"$FAKE_PGREP_REMAINING_FILE"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend
assert_contains "$FAKE_CRONTAB_FILE" '/home/operator/wispace-vault/snapshot.sh'
assert_not_contains "$FAKE_CRONTAB_FILE" 'host-scheduled-job.sh'
[[ "$(grep -c '^$' "$FAKE_CRONTAB_FILE")" == 1 ]]
cmp -s "$test_root/crontab.before-suspend" "$app_dir/.aihub-host-jobs-state/crontab"
[[ "$(cat "$FAKE_PGREP_REMAINING_FILE")" == 0 ]]
assert_contains "$FAKE_PGREP_PATTERN_FILE" '(^|/)aihub-ops-job\.sh'
assert_contains "$FAKE_PGREP_PATTERN_FILE" '(^|/)aihub-avatar-sweep\.sh'
assert_contains "$FAKE_PGREP_PATTERN_FILE" \
  '/scripts/ops/host-jobs/host-scheduled-job\.sh'
assert_contains "$FAKE_PGREP_PATTERN_FILE" \
  '/scripts/ops/host-scheduled-job\.sh'
assert_contains "$FAKE_PGREP_PATTERN_FILE" \
  '/scripts/ops/backups/backup-postgres\.sh'
assert_contains "$FAKE_PGREP_PATTERN_FILE" \
  '/scripts/ops/backups/backup-vault-snapshot\.sh'
assert_contains "$FAKE_PGREP_PATTERN_FILE" \
  '/scripts/ops/backups/ship-security-journal\.sh'
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend \
  >"$test_root/suspend-retry.out"
assert_contains "$test_root/suspend-retry.out" 'already suspended and drained'
cmp -s "$test_root/crontab.before-suspend" "$app_dir/.aihub-host-jobs-state/crontab"
cp "$FAKE_CRONTAB_FILE" "$test_root/suspended"

printf '0 2 * * * /home/operator/aihub-ops-job.sh quota\n' >"$FAKE_CRONTAB_FILE"
set +e
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend \
  >"$test_root/suspend-legacy-retry.out" 2>&1
suspend_status=$?
set -e
[[ "$suspend_status" == 1 ]]
assert_contains "$test_root/suspend-legacy-retry.out" 'managed jobs remain in the crontab'

cat >"$FAKE_CRONTAB_FILE" <<'CRON'
# BEGIN AIHUB MANAGED JOBS
0 3 * * * /tmp/host-scheduled-job.sh quota
# END AIHUB MANAGED JOBS
CRON
set +e
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend \
  >"$test_root/suspend-unsafe-retry.out" 2>&1
suspend_status=$?
set -e
[[ "$suspend_status" == 1 ]]
assert_contains "$test_root/suspend-unsafe-retry.out" 'managed jobs remain in the crontab'
assert_contains "$FAKE_CRONTAB_FILE" '# BEGIN AIHUB MANAGED JOBS'
cp "$FAKE_CRONTAB_FILE" "$test_root/conflicting"
cp "$test_root/suspended" "$FAKE_CRONTAB_FILE"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" restore
cmp -s "$test_root/crontab.before-suspend" "$FAKE_CRONTAB_FILE"
[[ ! -e "$app_dir/.aihub-host-jobs-state" ]]

# Failed CD on the aligned previous release uses the same recovery as manual restore.
(
  export APP_DIR="$app_dir" AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics"
  jobs="$app_dir/scripts/ops/host-jobs"
  saved="$app_dir/.aihub-host-jobs-state/crontab"
  metric="$AIHUB_HOST_JOB_METRICS_DIR/host-jobs-suspended.prom"
  sed -n '/^# BEGIN AIHUB MANAGED JOBS$/,$p' "$test_root/crontab.before-suspend" >"$test_root/managed"
  printf '# shared schedule\n5 4 * * * edited\n0 6 * * * added\n' >"$test_root/live"
  for mode in manual failed-deploy; do
    recover=("$jobs/install-host-jobs.sh" restore)
    if [[ $mode == failed-deploy ]]; then
      recover=("$jobs/finish-host-jobs.sh" finish failure bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb)
    fi
    printf '0 2 * * * edited\n0 3 * * * removed\n' >"$FAKE_CRONTAB_FILE"
    cat "$test_root/managed" >>"$FAKE_CRONTAB_FILE"
    "$jobs/install-host-jobs.sh" suspend
    cp "$test_root/live" "$FAKE_CRONTAB_FILE"
    "$jobs/install-host-jobs.sh" suspend
    "${recover[@]}"
    cmp <(cat "$test_root/live" "$test_root/managed") "$FAKE_CRONTAB_FILE"
    [[ ! -e "$saved" && ! -e "$metric" ]]

    rm "$FAKE_CRONTAB_FILE"
    "$jobs/install-host-jobs.sh" suspend
    "${recover[@]}"
    [[ ! -e "$FAKE_CRONTAB_FILE" && ! -e "$saved" && ! -e "$metric" ]]
    "$jobs/install-host-jobs.sh" suspend
    cp "$test_root/live" "$FAKE_CRONTAB_FILE"
    "${recover[@]}"
    cmp "$test_root/live" "$FAKE_CRONTAB_FILE"
    [[ ! -e "$saved" && ! -e "$metric" ]]

    cp "$test_root/crontab.before-suspend" "$FAKE_CRONTAB_FILE"
    "$jobs/install-host-jobs.sh" suspend
    cat "$test_root/live" "$test_root/conflicting" >"$FAKE_CRONTAB_FILE"
    if "${recover[@]}" >"$test_root/conflict.out" 2>&1; then exit 1; fi
    assert_contains "$test_root/conflict.out" 'inspect'
    cmp <(cat "$test_root/live" "$test_root/conflicting") "$FAKE_CRONTAB_FILE"
    cmp "$test_root/crontab.before-suspend" "$saved"
    [[ -s "$metric" ]]
    cp "$test_root/suspended" "$FAKE_CRONTAB_FILE"
    "${recover[@]}"
    cmp "$test_root/crontab.before-suspend" "$FAKE_CRONTAB_FILE"
    [[ ! -e "$saved" && ! -e "$metric" ]]
  done

  "$jobs/install-host-jobs.sh" suspend
  if FAKE_CRONTAB_READ_ERROR=true "$jobs/install-host-jobs.sh" restore; then exit 1; fi
  cmp "$test_root/suspended" "$FAKE_CRONTAB_FILE"
  cp "$test_root/live" "$test_root/edit"
  if FAKE_CRONTAB_EDIT="$test_root/edit" "$jobs/install-host-jobs.sh" restore; then exit 1; fi
  cmp "$test_root/live" "$FAKE_CRONTAB_FILE"
  if FAKE_CRONTAB_APPEND=true "$jobs/install-host-jobs.sh" restore; then exit 1; fi
  assert_contains "$FAKE_CRONTAB_FILE" 'concurrent-job'
  cmp "$test_root/crontab.before-suspend" "$saved"
  [[ -s "$metric" ]]
  rm "$FAKE_CRONTAB_FILE"
  "$jobs/install-host-jobs.sh" restore
  cmp "$test_root/managed" "$FAKE_CRONTAB_FILE"

  printf '0 2 * * * /home/operator/aihub-ops-job.sh quota\n' >"$test_root/legacy"
  cat "$test_root/legacy" "$test_root/crontab.before" >"$FAKE_CRONTAB_FILE"
  "$jobs/install-host-jobs.sh" suspend
  for conflict in '# BEGIN AIHUB MANAGED JOBS' "0 2 * * * '$jobs/host-scheduled-job.sh' quota"; do
    printf '%s\n' "$conflict" >"$FAKE_CRONTAB_FILE"
    if "$jobs/install-host-jobs.sh" restore; then exit 1; fi
    cmp <(printf '%s\n' "$conflict") "$FAKE_CRONTAB_FILE"
    [[ -s "$saved" && -s "$metric" ]]
  done
  cp "$test_root/live" "$FAKE_CRONTAB_FILE"
  "$jobs/install-host-jobs.sh" restore
  cmp <(cat "$test_root/live" "$test_root/legacy") "$FAKE_CRONTAB_FILE"
  cp "$test_root/crontab.before-suspend" "$FAKE_CRONTAB_FILE"
)
# Drive the real wrapper with a fixed UTC clock and the installed cron entries.
(
  export APP_DIR="$app_dir" AIHUB_HOST_JOB_METRICS_DIR="$test_root/daily-metrics"
  export AIHUB_HOST_JOB_LOG="$test_root/daily.log" FAKE_DOCKER_CALLS="$test_root/daily-calls"
  installer="$app_dir/scripts/ops/host-jobs/install-host-jobs.sh"
  mkdir "$test_root/clock"
  cat >"$test_root/clock/date" <<'STUB'
#!/usr/bin/env bash
if [[ $* == +%s ]]; then exec /usr/bin/date -u -d "$FAKE_NOW" +%s; fi
exec /usr/bin/date "$@"
STUB
  chmod +x "$test_root/clock/date"
  export PATH="$test_root/clock:$PATH"
  wait_for_log() {
    for ((n=0; n<200; n++)); do
      if grep -Fq "$1" "$AIHUB_HOST_JOB_LOG"; then return; fi
      sleep 0.05
    done
    assert_contains "$AIHUB_HOST_JOB_LOG" "$1"
  }

  # The deploy returns while the first job is blocked. The second waits its turn.
  : >"$AIHUB_HOST_JOB_LOG"
  FAKE_NOW='2026-12-25 23:58' "$installer" suspend
  FAKE_NOW='2026-12-26 01:22' "$installer" suspend
  exec 8>"$test_root/deploy.lock"
  "$REAL_FLOCK" -n 8
  FAKE_NOW='2026-12-26 01:36' FAKE_DOCKER_BLOCK_SERVICE=app-slot-b \
    FAKE_DOCKER_BLOCK_STARTED="$test_root/daily-start" FAKE_DOCKER_BLOCK_RELEASE="$test_root/daily-release" \
    "$REAL_TIMEOUT" 8s "$installer" restore
  exec 8>&-
  "$REAL_FLOCK" -n "$test_root/deploy.lock" true
  wait_for_log 'notification-sweep catch-up scheduled_at=2026-12-26T01:15:00Z'
  for ((n=0; n<100; n++)); do
    [[ ! -e "$test_root/daily-start" ]] || break
    sleep 0.05
  done
  [[ -e "$test_root/daily-start" && ! -e "$app_dir/.aihub-host-jobs-state" ]]
  [[ $(wc -l <"$FAKE_DOCKER_CALLS") == 1 ]]
  : >"$test_root/daily-release"
  wait_for_log 'registration-sweep catch-up scheduled_at=2026-12-26T01:35:00Z exit=0'
  [[ $(wc -l <"$FAKE_DOCKER_CALLS") == 4 ]]
  [[ $(grep -c 'notifications:sweep' "$FAKE_DOCKER_CALLS") == 2 ]]
  [[ $(grep -c 'registrations:sweep' "$FAKE_DOCKER_CALLS") == 2 ]]

  # An unrelated entry and a more frequent job are both due in this window.
  : >"$FAKE_DOCKER_CALLS"
  : >"$AIHUB_HOST_JOB_LOG"
  sed -i '1i 3 2 * * * unrelated' "$FAKE_CRONTAB_FILE"
  FAKE_NOW='2026-12-26 02:00:01' "$installer" suspend
  FAKE_NOW='2026-12-26 02:06' "$installer" restore
  [[ ! -s "$FAKE_DOCKER_CALLS" ]]

  # Changing the candidate's time must change install catch-up. Smoke still runs.
  candidate="$app_dir/.aihub-host-jobs-candidate/aihub.crontab"
  cp "$candidate" "$test_root/original-template"
  # Never turn a dry run into a bare, mutating wrapper invocation.
  sed -i 's/^0 2 /7 5 /; s/^30 2 /6 5 /; s/prune >/prune --dry-run true >/' "$candidate"
  FAKE_NOW='2026-12-26 05:06' "$installer" suspend
  FAKE_NOW='2026-12-26 05:08' "$installer" install
  wait_for_log 'quota catch-up scheduled_at=2026-12-26T05:07:00Z exit=0'
  [[ $(grep -c 'quota:reconcile' "$FAKE_DOCKER_CALLS") == 2 ]]
  [[ $(wc -l <"$FAKE_DOCKER_CALLS") == 6 ]]
  cp "$test_root/original-template" "$candidate"

  # Restore follows the actual saved schedule. A busy host defers work; a real
  # failure is logged once, and does not undo recovery or rerun either tier.
  : >"$FAKE_DOCKER_CALLS"
  FAKE_NOW='2026-12-27 05:07' "$installer" suspend
  exec 6>"$HOME/.aihub-host-job-locks/host-jobs.lock"
  "$REAL_FLOCK" -n 6
  FAKE_NOW='2026-12-27 05:08' FAKE_DOCKER_FAIL_SERVICE=app-slot-b "$installer" restore 6>&-
  wait_for_log 'quota deferred reason=host_job_active'
  [[ ! -s "$FAKE_DOCKER_CALLS" ]]
  exec 6>&-
  wait_for_log 'quota catch-up scheduled_at=2026-12-27T05:07:00Z exit=1'
  [[ $(wc -l <"$FAKE_DOCKER_CALLS") == 2 && ! -e "$app_dir/.aihub-host-jobs-state" ]]
  assert_contains "$FAKE_CRONTAB_FILE" '7 5 * * *'

  : >"$FAKE_DOCKER_CALLS"
  : >"$AIHUB_HOST_JOB_LOG"
  FAKE_NOW='2026-12-28 05:06' "$installer" suspend
  : >"$app_dir/.aihub-restore-fence"
  if FAKE_NOW='2026-12-28 05:08' "$installer" restore; then exit 1; fi
  [[ -d "$app_dir/.aihub-host-jobs-state" && ! -s "$FAKE_DOCKER_CALLS" ]]
  rm "$app_dir/.aihub-restore-fence"
  # The fence may also be raised while a deferred worker waits for the lock.
  FAKE_NOW='2026-12-28 05:08' FAKE_HOST_FLOCK_BUSY=true "$installer" restore
  wait_for_log 'quota deferred reason=host_job_active'
  : >"$app_dir/.aihub-restore-fence"
  wait_for_log 'quota catch-up scheduled_at=2026-12-28T05:07:00Z stopped reason=suspended_or_fenced'
  [[ ! -s "$FAKE_DOCKER_CALLS" ]]
  rm "$app_dir/.aihub-restore-fence"
  : >"$AIHUB_HOST_JOB_LOG"
  FAKE_NOW='2026-12-28 05:09' "$installer" install
  [[ $(wc -l <"$FAKE_DOCKER_CALLS") == 4 ]]
  assert_not_contains "$AIHUB_HOST_JOB_LOG" 'catch-up'
  # Multiple missed days still owe one run per job. The end is exclusive.
  : >"$FAKE_DOCKER_CALLS"
  FAKE_NOW='2026-12-28 05:10' "$installer" suspend
  FAKE_NOW='2026-12-30 02:00' "$installer" restore
  wait_for_log 'ttl-audit catch-up scheduled_at=2026-12-30T01:45:00Z exit=0'
  assert_contains "$AIHUB_HOST_JOB_LOG" 'quota catch-up scheduled_at=2026-12-29T02:00:00Z exit=0'
  [[ $(grep -c 'quota:reconcile' "$FAKE_DOCKER_CALLS") == 2 ]]
  cp "$test_root/crontab.before-suspend" "$FAKE_CRONTAB_FILE"
)

# A plain restore runs the backup catch-up, but the restore after a fence lift does
# not: lift takes its own mandatory backup (#2451 story 38).
: >"$FAKE_BACKUP_CALLS"
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" restore
[[ "$(grep -c '^catch-up $' "$FAKE_BACKUP_CALLS")" == 1 ]]
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend
AIHUB_BACKUP_POST_RESTORE=1 APP_DIR="$app_dir" \
  bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" restore
[[ "$(grep -c '^catch-up $' "$FAKE_BACKUP_CALLS")" == 1 ]]

# A Vault snapshot upload already running at pause time must finish before suspend returns.
backup_active="$test_root/backup-active"
backup_finished="$test_root/backup-finished"
export FAKE_BACKUP_ACTIVE_FILE="$backup_active"
export FAKE_BACKUP_ACTIVE_SCRIPT=backup-vault-snapshot
: >"$backup_active"
: >"$FAKE_PGREP_REMAINING_FILE"
backup_started_at=$(date +%s)
(
  sleep 2
  rm -f -- "$backup_active"
  : >"$backup_finished"
) &
backup_pid=$!
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend
wait "$backup_pid"
backup_elapsed=$(( $(date +%s) - backup_started_at ))
[[ -e "$backup_finished" && "$backup_elapsed" -ge 1 ]]
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" restore
unset FAKE_BACKUP_ACTIVE_FILE
unset FAKE_BACKUP_ACTIVE_SCRIPT

# An incomplete backup must preserve the live crontab and explain recovery.
mkdir "$app_dir/.aihub-host-jobs-state"
printf '0 2 * * * unrelated-job\n' >"$FAKE_CRONTAB_FILE"
printf 'saved but missing presence marker\n' >"$app_dir/.aihub-host-jobs-state/crontab"
cp "$FAKE_CRONTAB_FILE" "$test_root/crontab.before-damaged-restore"
set +e
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend \
  >"$test_root/suspend-damaged.out" 2>&1
suspend_status=$?
set -e
[[ "$suspend_status" == 1 ]]
cmp -s "$test_root/crontab.before-damaged-restore" "$FAKE_CRONTAB_FILE"
assert_contains "$test_root/suspend-damaged.out" 'inspect the saved backup before manual recovery'
set +e
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" install \
  >"$test_root/install-damaged.out" 2>&1
install_damaged_status=$?
set -e
[[ "$install_damaged_status" == 1 ]]
cmp -s "$test_root/crontab.before-damaged-restore" "$FAKE_CRONTAB_FILE"
assert_contains "$test_root/install-damaged.out" 'inspect the saved backup before manual recovery'
[[ -e "$app_dir/.aihub-host-jobs-state" ]]
set +e
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" restore \
  >"$test_root/restore-damaged.out" 2>&1
restore_status=$?
set -e
[[ "$restore_status" == 1 ]]
cmp -s "$test_root/crontab.before-damaged-restore" "$FAKE_CRONTAB_FILE"
assert_contains "$test_root/restore-damaged.out" 'inspect the saved backup before manual recovery'
[[ -e "$app_dir/.aihub-host-jobs-state" ]]

# A Production-success/Sandbox-rollback outcome keeps the schedule suspended
# and signals the operator until a retry aligns both active revisions.
rm -rf -- "$app_dir/.aihub-host-jobs-state"
cp "$test_root/crontab.before" "$FAKE_CRONTAB_FILE"
AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics" APP_DIR="$app_dir" \
  bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend
assert_contains "$test_root/metrics/host-jobs-suspended.prom" 'reason="deployment"'
suspension_since=$(awk '$1 == "aihub_host_jobs_suspended_since_timestamp_seconds" { print $2 }' "$test_root/metrics/host-jobs-suspended.prom")
cat >"$app_dir/scripts/ops/blue-green/blue-green-host.sh" <<'STATUS'
#!/usr/bin/env bash
printf 'production active_slot=b sha=cccccccccccccccccccccccccccccccccccccccc service=app-slot-b\n'
printf 'sandbox active_slot=a sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb service=app-sandbox\n'
STATUS
set +e
AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics" APP_DIR="$app_dir" \
  bash "$app_dir/scripts/ops/host-jobs/finish-host-jobs.sh" finish failure \
  cccccccccccccccccccccccccccccccccccccccc >"$test_root/mixed-revisions.out" 2>&1
finish_status=$?
set -e
[[ "$finish_status" == 1 ]]
assert_contains "$test_root/mixed-revisions.out" 'host jobs remain suspended'
assert_not_contains "$FAKE_CRONTAB_FILE" 'host-scheduled-job.sh'
[[ -d "$app_dir/.aihub-host-jobs-state" ]]
assert_contains "$test_root/metrics/host-jobs-suspended.prom" 'reason="mixed_revisions"'
[[ "$(awk '$1 == "aihub_host_jobs_suspended_since_timestamp_seconds" { print $2 }' "$test_root/metrics/host-jobs-suspended.prom")" == "$suspension_since" ]]
cat >"$app_dir/scripts/ops/blue-green/blue-green-host.sh" <<'STATUS'
#!/usr/bin/env bash
printf 'production active_slot=b sha=cccccccccccccccccccccccccccccccccccccccc service=app-slot-b\n'
printf 'sandbox active_slot=a sha=cccccccccccccccccccccccccccccccccccccccc service=app-sandbox\n'
STATUS
AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics" APP_DIR="$app_dir" \
  bash "$app_dir/scripts/ops/host-jobs/finish-host-jobs.sh" finish success \
  cccccccccccccccccccccccccccccccccccccccc
assert_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB MANAGED JOBS'
[[ ! -e "$test_root/metrics/host-jobs-suspended.prom" ]]

# Exercise the documented rollback command, including nested status calls under
# the deployment lock. Substitute host I/O below the real rollback state machine.
(
  export APP_DIR="$app_dir" AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics"
  export FAKE_EXPECT_SUSPENDED_CRON=true
  jobs="$app_dir/scripts/ops/host-jobs"
  cli="$app_dir/scripts/ops/blue-green/blue-green-host.sh"
  metric="$AIHUB_HOST_JOB_METRICS_DIR/host-jobs-suspended.prom"
  saved="$app_dir/.aihub-host-jobs-state/crontab"
  history="$app_dir/.aihub-deploy-state/releases.tsv"
  mkdir -p "$(dirname "$history")"
  cp "$repository_root"/scripts/ops/blue-green/*.sh "$(dirname "$cli")/"
  cat >"$app_dir/.env.production" <<'ENV'
AIHUB_PRODUCTION_HOST=production.test
AIHUB_SANDBOX_ENABLED=true
AIHUB_SANDBOX_HOST=sandbox.test
AIHUB_SANDBOX_ORG_IDS=test
ENV
  cat >"$app_dir/host-fixture.sh" <<'HOST'
active_slot() { cat "$2"; }
container_id() { printf '%s' "$1"; }
container_revision() {
  case "$1" in
    *-slot-b) printf '%040d' 2 ;;
    *) printf '%040d' 1 ;;
  esac
}
check_vault_agent() { :; }
compose_override_supported() { :; }
select_rollback_inputs() {
  if [[ ${EDIT_CRON:-false} == true ]]; then
    echo '0 1 * * * unrelated-job' >>"$FAKE_CRONTAB_FILE"
    return 1
  fi
}
rollback_image() { printf 'ghcr.io/aihub-ecosystem/aihub-be@sha256:%064d' 1; }
ensure_local_image() { :; }
snapshot_live_configs() { :; }
container_running() { :; }
rate_transition_required() { printf false; }
write_app_logging_override() { :; }
start_candidate() { :; }
verify_container_release_identity() { :; }
apply_slots() {
  if grep -q 'BEGIN AIHUB' "$FAKE_CRONTAB_FILE" || [[ ! -s "$FAKE_PGREP_PATTERN_FILE" || $(cat "$FAKE_PGREP_REMAINING_FILE") != 0 ]]; then
    echo 'route applied before suspension and drain' >&2
    exit 90
  fi
  printf '%s' "$1" >"$API_CONFIG"
  printf '%s' "$2" >"$SANDBOX_CONFIG"
}
probe_window() {
  case "${FAIL_PROBES:-}:$3" in
    all:* | smoke:rollback-smoke-*) return 1 ;;
  esac
}
probe_container_dependencies() { :; }
container_ready() { :; }
candidate_state_safe() { :; }
app_containers_safe() { :; }
drain_old_slot() { :; }
capture_resources() { :; }
HOST
  sed -e 's|^readonly API_CONFIG=.*|readonly API_CONFIG=production.slot|' \
    -e 's|^readonly SANDBOX_CONFIG=.*|readonly SANDBOX_CONFIG=sandbox.slot|' \
    -e '/^case "\$COMMAND" in/i source ./host-fixture.sh' \
    "$repository_root/scripts/ops/blue-green/blue-green-host.sh" >"$cli"
  chmod 755 "$cli"
  cat >"$bin_dir/flock" <<'LOCK'
#!/usr/bin/env bash
[[ -n "$REAL_FLOCK" ]] || exit 0
if [[ $1 == -E ]]; then exec "$REAL_FLOCK" -n 8; fi
exec "$REAL_FLOCK" "$@"
LOCK
  cp "$FAKE_CRONTAB_FILE" "$test_root/installed"
  printf b >"$app_dir/production.slot"
  printf b >"$app_dir/sandbox.slot"
  for tier in production sandbox; do
    printf 'now\tdeploy\t%s\ta\t%040d\tb\t%040d\n' "$tier" 1 2 >>"$history"
  done
  for tier in production sandbox; do
    rm -f "$FAKE_PGREP_PATTERN_FILE"
    printf 1 >"$FAKE_PGREP_REMAINING_FILE"
    "$cli" rollback "$tier"
    [[ $(cat "$app_dir/$tier.slot") == a ]]
    assert_contains "$metric" 'reason="mixed_revisions"'
    assert_not_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB'
    assert_contains "$FAKE_CRONTAB_FILE" 'snapshot.sh'
    cmp "$test_root/installed" "$saved"
    : >"$FAKE_DOCKER_CALLS"
    if "$jobs/host-scheduled-job.sh" registration-sweep; then exit 1; fi
    [[ ! -s "$FAKE_DOCKER_CALLS" ]]
    printf b >"$app_dir/$tier.slot"
    "$jobs/finish-host-jobs.sh" finish success "$(printf '%040d' 2)"
    cmp "$test_root/installed" "$FAKE_CRONTAB_FILE"
    [[ ! -e "$metric" && ! -e "$saved" ]]
  done

  if FAKE_CRONTAB_FAIL_ONCE=true FAKE_CRONTAB_FAIL_FILE="$test_root/refused" \
    "$cli" rollback production >"$test_root/refusal" 2>&1; then exit 1; fi
  assert_contains "$test_root/refusal" 'could not suspend'
  [[ $(cat "$app_dir/production.slot") == b ]]
  cmp "$test_root/installed" "$FAKE_CRONTAB_FILE"

  if FAKE_PGREP_ERROR=true "$cli" rollback sandbox >"$test_root/drain" 2>&1; then exit 1; fi
  assert_contains "$test_root/drain" 'cannot verify scheduled host jobs drained'
  [[ $(cat "$app_dir/sandbox.slot") == b ]]
  cmp "$test_root/installed" "$FAKE_CRONTAB_FILE"

  mv "$history" "$history.saved"
  : >"$FAKE_DOCKER_CALLS"
  if "$cli" rollback production; then exit 1; fi
  assert_contains "$FAKE_DOCKER_CALLS" 'app-slot-b timeout=180'
  assert_contains "$FAKE_DOCKER_CALLS" 'app-sandbox-slot-b timeout=180'
  cmp "$test_root/installed" "$FAKE_CRONTAB_FILE"
  [[ ! -e "$metric" ]]
  if FAKE_DOCKER_FAIL_SERVICE=app-slot-b "$cli" rollback production >"$test_root/smoke" 2>&1; then exit 1; fi
  assert_contains "$test_root/smoke" 'installed scheduled-job smoke failed'
  [[ -s "$metric" && -s "$saved" ]]
  assert_not_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB'
  # A subsequent refusal cannot lift another operation's suspension.
  if "$cli" rollback sandbox; then exit 1; fi
  cmp "$test_root/installed" "$saved"
  assert_not_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB'
  mv "$history.saved" "$history"
  "$cli" rollback sandbox
  assert_contains "$metric" 'reason="mixed_revisions"'
  cmp "$test_root/installed" "$saved"
  printf b >"$app_dir/sandbox.slot"
  "$jobs/finish-host-jobs.sh" finish success "$(printf '%040d' 2)"

  if FAIL_PROBES=smoke "$cli" rollback production; then exit 1; fi
  [[ $(cat "$app_dir/production.slot") == b && ! -e "$metric" ]]
  cmp "$test_root/installed" "$FAKE_CRONTAB_FILE"

  # Route files look aligned again, but even the recovery probe failed.
  if FAIL_PROBES=all "$cli" rollback production; then exit 1; fi
  [[ $(cat "$app_dir/production.slot") == b && -s "$metric" ]]
  assert_not_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB'
  "$jobs/finish-host-jobs.sh" finish success "$(printf '%040d' 2)"
  cmp "$test_root/installed" "$FAKE_CRONTAB_FILE"
  [[ ! -e "$metric" ]]

  # An unrelated edit after suspension must survive automatic recovery.
  if EDIT_CRON=true "$cli" rollback production >"$test_root/edited" 2>&1; then exit 1; fi
  assert_contains "$test_root/edited" 'crontab changed during rollback'
  assert_contains "$FAKE_CRONTAB_FILE" 'unrelated-job'
  assert_not_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB'
  [[ -s "$metric" ]]
  "$jobs/finish-host-jobs.sh" finish success "$(printf '%040d' 2)"
  assert_contains "$FAKE_CRONTAB_FILE" 'unrelated-job'
  assert_contains "$FAKE_CRONTAB_FILE" 'BEGIN AIHUB'
  [[ ! -e "$metric" ]]
)

# While the restore fence holds, the wrapper and the installer
# install/restore refuse before any side effect; suspend stays allowed (#2436).
: >"$app_dir/.aihub-restore-fence"
: >"$FAKE_DOCKER_CALLS"
set +e
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/host-scheduled-job.sh" report \
  >"$test_root/fence-wrapper.out" 2>&1
fence_status=$?
set -e
[[ "$fence_status" == 1 ]]
assert_contains "$test_root/fence-wrapper.out" 'restore fence'
[[ ! -s "$FAKE_DOCKER_CALLS" ]] || { echo 'wrapper dispatched while the restore fence held' >&2; exit 1; }
for fenced_command in install restore; do
  set +e
  APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" "$fenced_command" \
    >"$test_root/fence-installer.out" 2>&1
  fence_status=$?
  set -e
  [[ "$fence_status" == 1 ]]
  assert_contains "$test_root/fence-installer.out" 'restore fence'
done
APP_DIR="$app_dir" bash "$app_dir/scripts/ops/host-jobs/install-host-jobs.sh" suspend \
  >"$test_root/fence-suspend.out" 2>&1
assert_contains "$test_root/fence-suspend.out" 'suspended and drained'
rm "$app_dir/.aihub-restore-fence"

printf 'host installer test passed: smoke rollback, schedule suspend/drain/restore, backup catch-up, restore fence\n'
