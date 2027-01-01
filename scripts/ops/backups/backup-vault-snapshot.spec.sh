#!/usr/bin/env bash
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
script="$repository_root/scripts/ops/backups/backup-vault-snapshot.sh"
test_root="$(mktemp -d)"
trap 'rm -rf -- "$test_root"' EXIT

fail_test() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

make_home() {
  local home=$1
  mkdir -p -- "$home/wispace-vault/snapshots" "$home/bin" "$home/tools"
  cat >"$home/.aihub-backup.env" <<'CONFIG'
R2_ACCOUNT_ID=account
R2_ACCESS_KEY_ID=access
R2_SECRET_ACCESS_KEY=secret
R2_BUCKET=test-bucket
VAULT_AGE_RECIPIENT="age1recipient age1secondrecipient"
CONFIG
  chmod 600 "$home/.aihub-backup.env"
  cat >"$home/tools/age" <<'AGE'
#!/usr/bin/env bash
set -euo pipefail
output=
input=
while (($#)); do
  case "$1" in
    -r) shift 2 ;;
    -o) output=$2; shift 2 ;;
    *) input=$1; shift ;;
  esac
done
printf 'fake-age-ciphertext\n' >"$output"
cat -- "$input" >>"$output"
AGE
  chmod 700 "$home/tools/age"
  cat >"$home/bin/sudo" <<'SUDO'
#!/usr/bin/env bash
set -euo pipefail
[[ ${1:-} == -n && ${2:-} == docker ]] || exit 2
shift 2
[[ ${1:-} == run ]] || exit 2
shift
mount=
while (($#)); do
  case "$1" in
    --rm) shift ;;
    --env-file) shift 2 ;;
    -v) mount=$2; shift 2 ;;
    *) shift; break ;;
  esac
done
command=$1
shift
case "$command" in
  copyto)
    source_path=${mount%%:/data:rw}/$(basename -- "$1")
    destination=${FAKE_R2_DIR}/${2#r2:}
    mkdir -p -- "$(dirname -- "$destination")"
    cp -- "$source_path" "$destination"
    ;;
  hashsum)
    [[ ${1:-} == sha256 && ${3:-} == --download ]] || exit 3
    destination=${FAKE_R2_DIR}/${2#r2:}
    printf '%s %s\n' "$(sha256sum -- "$destination" | awk '{print $1}')" "$(basename -- "$destination")"
    ;;
  *) exit 4 ;;
esac
SUDO
  chmod 700 "$home/bin/sudo"
  cat >"$home/bin/flock" <<'FLOCK'
#!/usr/bin/env bash
exit 0
FLOCK
  chmod 700 "$home/bin/flock"
}

run_backup() {
  local home=$1 fake_r2=$2 now=$3 scheduled=${4:-true}
  local -a schedule_args=()
  [[ "$scheduled" != true ]] || schedule_args=(--scheduled)
  env HOME="$home" PATH="$home/bin:$PATH" \
    AIHUB_BACKUP_CONFIG="$home/.aihub-backup.env" \
    AIHUB_BACKUP_AGE_BIN="$home/tools/age" \
    AIHUB_BACKUP_TOOLS_DIR="$home/tools" \
    AIHUB_HOST_JOB_METRICS_DIR="$home/metrics" \
    AIHUB_BACKUP_NOW="$now" FAKE_R2_DIR="$fake_r2" \
    bash "$script" "${schedule_args[@]}" || {
      local status=$?
      cat "$home/aihub-vault-backup.log" >&2 2>/dev/null || true
      return "$status"
    }
}

home="$test_root/home-success"
fake_r2="$test_root/r2-success"
make_home "$home"
printf 'valid fake Vault archive\n' | gzip >"$home/wispace-vault/snapshots/vault-snapshot-20270101-030001.snap"
run_backup "$home" "$fake_r2" '2027-01-01T03:20:00Z'
mapfile -t uploaded < <(find "$fake_r2/test-bucket/vault" -type f -name '*.snap.age')
[[ ${#uploaded[@]} == 1 ]] || fail_test 'expected exactly one encrypted Vault snapshot'
assert_success_metric="$home/metrics/vault-snapshot-success.prom"
[[ -f "$assert_success_metric" ]] || fail_test 'success metric missing'
[[ $(stat -c %a "$assert_success_metric") == 644 ]] || fail_test 'success metric mode'
grep -q 'task="vault-snapshot"' "$assert_success_metric" || fail_test 'wrong success metric task'
grep -q 'aihub_host_job_max_age_seconds{task="vault-snapshot"} 90000' "$assert_success_metric" ||
  fail_test 'success metric max age'
[[ $(head -n 1 "${uploaded[0]}") == 'fake-age-ciphertext' ]] || fail_test 'snapshot was not encrypted before upload'

manual_home="$test_root/home-manual"
manual_r2="$test_root/r2-manual"
make_home "$manual_home"
printf 'manual rehearsal snapshot\n' | gzip >"$manual_home/wispace-vault/snapshots/vault-snapshot-20270101-030001.snap"
run_backup "$manual_home" "$manual_r2" '2027-01-01T03:20:00Z' false
mapfile -t manual_uploaded < <(find "$manual_r2/test-bucket/vault" -type f -name '*.snap.age')
[[ ${#manual_uploaded[@]} == 1 ]] || fail_test 'manual rehearsal snapshot was not uploaded'
[[ ! -e "$manual_home/metrics/vault-snapshot-success.prom" ]] ||
  fail_test 'manual rehearsal upload polluted scheduled-job metrics'

invalid_home="$test_root/home-invalid"
invalid_r2="$test_root/r2-invalid"
make_home "$invalid_home"
printf 'not a gzip stream\n' >"$invalid_home/wispace-vault/snapshots/vault-snapshot-20270101-030001.snap"
if run_backup "$invalid_home" "$invalid_r2" '2027-01-01T03:20:00Z'; then
  fail_test 'invalid snapshot archive unexpectedly uploaded'
fi
[[ ! -e "$invalid_r2/test-bucket/vault" ]] || fail_test 'invalid snapshot created an R2 object'
grep -q 'vault-snapshot failed reason=snapshot_integrity_check_failed' "$invalid_home/aihub-vault-backup.log" ||
  fail_test 'invalid snapshot failure was not recorded'

stale_home="$test_root/home-stale"
stale_r2="$test_root/r2-stale"
make_home "$stale_home"
printf 'stale fake Vault archive\n' | gzip >"$stale_home/wispace-vault/snapshots/vault-snapshot-20270101-010000.snap"
if run_backup "$stale_home" "$stale_r2" '2027-01-01T03:20:00Z'; then
  fail_test 'stale snapshot unexpectedly uploaded'
fi
[[ ! -e "$stale_r2/test-bucket/vault" ]] || fail_test 'stale snapshot created an R2 object'
grep -q 'vault-snapshot failed reason=snapshot_stale' "$stale_home/aihub-vault-backup.log" ||
  fail_test 'stale snapshot failure was not recorded'

no_recipient_home="$test_root/home-no-recipient"
make_home "$no_recipient_home"
sed -i 's/^VAULT_AGE_RECIPIENT=.*/VAULT_AGE_RECIPIENT=/' "$no_recipient_home/.aihub-backup.env"
chmod 600 "$no_recipient_home/.aihub-backup.env"
if run_backup "$no_recipient_home" "$test_root/r2-no-recipient" '2027-01-01T03:20:00Z'; then
  fail_test 'missing Vault recipient unexpectedly succeeded'
fi
grep -q 'vault-snapshot failed reason=config_missing_AGE_RECIPIENT' "$no_recipient_home/aihub-vault-backup.log" ||
  fail_test 'missing recipient failure was not recorded'

one_recipient_home="$test_root/home-one-recipient"
make_home "$one_recipient_home"
sed -i 's/^VAULT_AGE_RECIPIENT=.*/VAULT_AGE_RECIPIENT=age1recipient/' "$one_recipient_home/.aihub-backup.env"
chmod 600 "$one_recipient_home/.aihub-backup.env"
if run_backup "$one_recipient_home" "$test_root/r2-one-recipient" '2027-01-01T03:20:00Z'; then
  fail_test 'one recipient unexpectedly satisfied two-custodian policy'
fi
grep -q 'vault-snapshot failed reason=config_missing_second_custodian_recipient' "$one_recipient_home/aihub-vault-backup.log" ||
  fail_test 'missing second custodian recipient failure was not recorded'

printf 'backup-vault-snapshot.spec.sh: OK\n'
