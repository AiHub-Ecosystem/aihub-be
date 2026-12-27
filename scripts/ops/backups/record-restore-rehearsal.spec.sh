#!/usr/bin/env bash
# Exercises scripts/ops/backups/record-restore-rehearsal.sh: accepted fixed
# commands, tunnel-probe `true` no-op, metric content and mode, log line, and
# rejection of anything else without evaluation (#2454).
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
script="$repository_root/scripts/ops/backups/record-restore-rehearsal.sh"
test_root="$(mktemp -d)"
trap '[[ -n "${KEEP:-}" ]] || rm -rf -- "$test_root"' EXIT
trap 'printf "Record restore rehearsal spec failed at line %s\n" "$LINENO" >&2' ERR

metrics_dir="$test_root/metrics"
log_file="$test_root/record.log"
sentinel="$test_root/should-not-exist"

assert_eq() {
  [[ "$1" == "$2" ]] || { printf 'expected %s, got %s (%s)\n' "$2" "$1" "${3:-}" >&2; exit 1; }
}
assert_contains() {
  grep -Fq -- "$2" "$1" || { printf 'expected %s to contain: %s\n' "$1" "$2" >&2; cat "$1" >&2; exit 1; }
}
assert_not_contains() {
  if grep -Fq -- "$2" "$1"; then printf 'expected %s not to contain: %s\n' "$1" "$2" >&2; exit 1; fi
}

run_record() { # original_command
  AIHUB_HOST_JOB_METRICS_DIR="$metrics_dir" \
    AIHUB_REHEARSAL_RECORD_LOG="$log_file" \
    SSH_ORIGINAL_COMMAND="$1" \
    bash "$script"
}

# 1. `true` no-op used by route-ssh-through-tunnel.sh exits 0 and writes nothing.
run_record 'true'
[[ ! -e "$metrics_dir" && ! -e "$log_file" ]] || { echo 'true no-op wrote metrics or log' >&2; exit 1; }

# 2. Each accepted command writes the exact scheduled-job metric shape, mode 644,
# and one log line.
run_record 'restore-rehearsal success'
f="$metrics_dir/restore-rehearsal-success.prom"
[[ -f "$f" ]] || { echo 'missing restore-rehearsal-success.prom' >&2; exit 1; }
assert_eq "$(stat -c %a "$f")" 644 'metric file mode'
assert_contains "$f" 'aihub_host_job_last_success_timestamp_seconds{task="restore-rehearsal"} '
assert_contains "$f" 'aihub_host_job_max_age_seconds{task="restore-rehearsal"} 691200'
assert_eq "$(wc -l <"$log_file")" 1 'log line count'
assert_contains "$log_file" 'restore-rehearsal outcome=success'

run_record 'restore-rehearsal failure'
f="$metrics_dir/restore-rehearsal-failure.prom"
[[ -f "$f" ]] || { echo 'missing restore-rehearsal-failure.prom' >&2; exit 1; }
assert_eq "$(stat -c %a "$f")" 644 'metric file mode'
assert_contains "$f" 'aihub_host_job_last_failure_timestamp_seconds{task="restore-rehearsal"} '
assert_not_contains "$f" 'max_age_seconds'
assert_eq "$(wc -l <"$log_file")" 2 'log line count'
assert_contains "$log_file" 'restore-rehearsal outcome=failure'

run_record 'backup-bucket-rules success'
f="$metrics_dir/backup-bucket-rules-success.prom"
[[ -f "$f" ]] || { echo 'missing backup-bucket-rules-success.prom' >&2; exit 1; }
assert_eq "$(stat -c %a "$f")" 644 'metric file mode'
assert_contains "$f" 'aihub_host_job_last_success_timestamp_seconds{task="backup-bucket-rules"} '
assert_contains "$f" 'aihub_host_job_max_age_seconds{task="backup-bucket-rules"} 172800'
assert_eq "$(wc -l <"$log_file")" 3 'log line count'
assert_contains "$log_file" 'backup-bucket-rules outcome=success'

run_record 'backup-bucket-rules failure'
f="$metrics_dir/backup-bucket-rules-failure.prom"
[[ -f "$f" ]] || { echo 'missing backup-bucket-rules-failure.prom' >&2; exit 1; }
assert_eq "$(stat -c %a "$f")" 644 'metric file mode'
assert_contains "$f" 'aihub_host_job_last_failure_timestamp_seconds{task="backup-bucket-rules"} '
assert_not_contains "$f" 'max_age_seconds'
assert_eq "$(wc -l <"$log_file")" 4 'log line count'
assert_contains "$log_file" 'backup-bucket-rules outcome=failure'

# 3. Rejected commands exit 2, write nothing, and never execute shell syntax.
rm -rf -- "$metrics_dir" "$log_file"
rejected=(
  ''
  'restore-rehearsal success extra'
  'restore-rehearsal success; id'
  $'restore-rehearsal success\nbackup-bucket-rules failure'
  "\$(touch $sentinel)"
  'backup-bucket-rules attention'
  ' restore-rehearsal success'
  'restore-rehearsal success '
)
for bad in "${rejected[@]}"; do
  trap - ERR
  set +e
  run_record "$bad" >/dev/null 2>&1
  rc=$?
  set -e
  trap 'printf "Record restore rehearsal spec failed at line %s\n" "$LINENO" >&2' ERR
  assert_eq "$rc" 2 "rejected command did not exit 2: [$bad]"
  [[ ! -e "$metrics_dir" && ! -e "$log_file" && ! -e "$sentinel" ]] || {
    printf 'rejected command wrote output or executed: [%s]\n' "$bad" >&2
    exit 1
  }
done

# Unset SSH_ORIGINAL_COMMAND also exits 2 and writes nothing.
trap - ERR
set +e
env -u SSH_ORIGINAL_COMMAND AIHUB_HOST_JOB_METRICS_DIR="$metrics_dir" \
  AIHUB_REHEARSAL_RECORD_LOG="$log_file" bash "$script" >/dev/null 2>&1
rc=$?
set -e
trap 'printf "Record restore rehearsal spec failed at line %s\n" "$LINENO" >&2' ERR
assert_eq "$rc" 2 'unset SSH_ORIGINAL_COMMAND'
[[ ! -e "$metrics_dir" && ! -e "$log_file" ]] || { echo 'unset command wrote output' >&2; exit 1; }

printf 'Record restore rehearsal spec passed: accepted commands, true no-op, metrics, modes, rejections\n'
