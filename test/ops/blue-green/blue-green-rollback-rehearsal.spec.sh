#!/usr/bin/env bash
# Exercises rollback evidence and recovery without Docker, nginx, or host access.
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repository_root"
test_root="$(mktemp -d)"
trap 'rm -rf -- "$test_root"' EXIT
source test/ops/blue-green/blue-green-spec-helpers.sh
chmod() {
  printf '%s\n' "$*" >>"$test_root/chmod-calls"
  [[ "${chmod_failure_target:-}" != "$2" ]] || return 1
  command chmod "$@"
}

for name in record_rollback_attempt start_rollback_record finish_rollback_record install_rollback_recording; do
  definition="$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
  [[ -n "$definition" ]] || fail "$name is missing from blue-green-host.sh"
  eval "$definition"
done

old_revision=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
new_revision=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
STATE_DIR="$test_root/timing"
mkdir -p "$STATE_DIR"
SECONDS=10
start_rollback_record manual sandbox "$new_revision" "$old_revision"
SECONDS=$((rollback_record_seconds + 7))
finish_rollback_record success 0
finish_rollback_record failed 1
evidence="$STATE_DIR/rollback-attempts.tsv"
assert_equals "$(wc -l <"$evidence" | tr -d ' ')" 2 'one start and one completion per attempt'
awk -F '\t' -v from="$new_revision" -v to="$old_revision" '
  NF != 10 { exit 1 }
  NR == 1 { id=$1; started=$2; if ($3 != "-" || $4 != "-" || $9 != "started" || $10 != "-") exit 1 }
  NR == 2 { if ($1 != id || $2 != started || $3 !~ /Z$/ || $4 !~ /^[0-9]+$/ || $4 < 7 || $5 != "manual" || $6 != "sandbox" || $7 != from || $8 != to || $9 != "success" || $10 != 0) exit 1 }
' "$evidence" || fail 'timed rollback evidence fields'
assert_contains "$test_root/chmod-calls" "600 $evidence" 'evidence permissions are set explicitly'
# Git Bash on NTFS cannot represent Unix modes; CI verifies the actual mode.
if [[ "$OSTYPE" != msys* ]]; then
  assert_equals "$(stat -c %a "$evidence")" 600 'rollback evidence is operator-only'
fi

# Invalid revision text cannot create extra TSV rows or leak arbitrary values.
start_rollback_record automatic production $'secret\tvalue\nnew-row' disabled
finish_rollback_record failed 12
assert_equals "$(tail -n 1 "$evidence" | cut -f7-10)" $'unknown\tdisabled\tfailed\t12' 'bounded revision metadata'

STATE_DIR="$test_root/superseded"
mkdir -p "$STATE_DIR"
start_rollback_record automatic production "$new_revision" "$old_revision"
start_rollback_record manual sandbox "$old_revision" "$new_revision"
finish_rollback_record success 0
evidence="$STATE_DIR/rollback-attempts.tsv"
assert_equals "$(wc -l <"$evidence" | tr -d ' ')" 4 'new attempt finalizes an earlier unresolved attempt'
assert_equals "$(sed -n '2p' "$evidence" | cut -f5-10)" \
  "$(printf 'automatic\tproduction\t%s\t%s\tfailed\t1' "$new_revision" "$old_revision")" 'superseded attempt keeps its original identity and failure'
assert_equals "$(tail -n 1 "$evidence" | cut -f5-10)" \
  "$(printf 'manual\tsandbox\t%s\t%s\tsuccess\t0' "$old_revision" "$new_revision")" 'next attempt has independent evidence'
[[ "$(head -n 1 "$evidence" | cut -f1)" != "$(tail -n 1 "$evidence" | cut -f1)" ]] || fail 'attempt IDs must be unique within a process'

STATE_DIR="$test_root/clock-reset"
mkdir -p "$STATE_DIR"
SECONDS=100
start_rollback_record manual production "$new_revision" "$old_revision"
SECONDS=50
finish_rollback_record failed 1
assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f4)" 0 'elapsed time cannot become negative'

# The owner process finalizes an unresolved attempt even when a caller caught
# the original failure; a child process cannot finish its parent's attempt.
STATE_DIR="$test_root/unfinished"
mkdir -p "$STATE_DIR"
(
  install_rollback_recording
  start_rollback_record automatic sandbox "$new_revision" "$old_revision"
  ( finish_rollback_record success 0 )
  exit 0
)
assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f9-10)" $'failed\t1' 'unconfirmed recovery never becomes success on exit'

STATE_DIR="$test_root/exit-code"
mkdir -p "$STATE_DIR"
code=0
(
  install_rollback_recording
  start_rollback_record manual production "$new_revision" "$old_revision"
  exit 23
) || code=$?
assert_equals "$code" 23 'recording preserves failing process status'
assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f9-10)" $'failed\t23' 'failing status is recorded'

for signal in INT TERM; do
  STATE_DIR="$test_root/interrupted-$signal"
  mkdir -p "$STATE_DIR"
  code=0
  (
    install_rollback_recording
    start_rollback_record rehearsal sandbox "$new_revision" "$old_revision"
    kill -"$signal" "$BASHPID"
  ) || code=$?
  expected_code=130
  if [[ "$signal" == TERM ]]; then expected_code=143; fi
  assert_equals "$code" "$expected_code" "$signal preserves interrupted process status"
  assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f5,9,10)" \
    "$(printf 'rehearsal\tfailed\t%s' "$expected_code")" 'interrupted rehearsal is not successful'
done

# Evidence I/O must never prevent the recovery itself or replace its status.
STATE_DIR="$test_root/unwritable"
mkdir -p "$STATE_DIR/rollback-attempts.tsv"
start_rollback_record manual production "$new_revision" "$old_revision" 2>"$test_root/recording-error"
finish_rollback_record success 0 2>>"$test_root/recording-error"
assert_contains "$test_root/recording-error" 'could not record rollback evidence' 'recording failure is visible'
code=0
(
  install_rollback_recording
  start_rollback_record manual production "$new_revision" "$old_revision"
  exit 27
) 2>>"$test_root/recording-error" || code=$?
assert_equals "$code" 27 'evidence-write failure does not mask the original failing status'

STATE_DIR="$test_root/permission-failure"
mkdir -p "$STATE_DIR"
chmod_failure_target="$STATE_DIR/rollback-attempts.tsv"
start_rollback_record manual production "$new_revision" "$old_revision" 2>"$test_root/permission-error"
finish_rollback_record success 0 2>>"$test_root/permission-error"
assert_contains "$test_root/permission-error" 'could not record rollback evidence' 'evidence permission failure is visible without blocking recovery'
unset chmod_failure_target

printf 'blue-green rollback evidence spec: ok\n'

# Drive the real cutover failure and rollback functions. Only host boundaries
# are replaced; release/pending state, evidence, and recovery gates are real.
for name in deploy_tier rollback_current_tier record_release write_pending clear_pending check_tier_vault_agents \
  retained_dir set_rollback_nginx_override; do
  eval "$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
done

HISTORY_FILE="$test_root/unwritable-history"
mkdir -p "$HISTORY_FILE"
assert_fails record_release rollback sandbox b "$new_revision" a "$old_revision"
HISTORY_FILE="$test_root/history-permission-error.tsv"
chmod_failure_target="$HISTORY_FILE"
assert_fails record_release rollback sandbox b "$new_revision" a "$old_revision"
unset chmod_failure_target

API_CONFIG=api.conf
SANDBOX_CONFIG=sandbox.conf
sandbox_routed=true
AIHUB_IMAGE=candidate-image
check_vault_agent() { [[ "$scenario" != vault-failure ]]; }
production_host=api.example.test
sandbox_host=sandbox.example.test
candidate_restart_baseline=0
edge_monitor_failures=
active_slot() {
  if [[ "$1" == production ]]; then printf '%s\n' "$production_slot"; else printf '%s\n' "$sandbox_slot"; fi
}
other_slot() { [[ "$1" == a ]] && printf 'b\n' || printf 'a\n'; }
service_for_slot() { printf '%s-%s\n' "$1" "$2"; }
container_id() { printf 'id-%s\n' "$1"; }
container_running() { return 0; }
container_revision() {
  if [[ "$1" == id-sandbox-b ]]; then printf '%s\n' "$new_revision"; else printf '%s\n' "$old_revision"; fi
}
rate_transition_required() { printf 'false\n'; }
retain_live_nginx() { return 0; }
start_candidate() { candidate_running=true; }
apply_slots() { production_slot="$1"; sandbox_slot="$2"; }
probe_window() {
  case "$3" in
    cutover-smoke-sandbox) [[ "$scenario" != automatic && "$scenario" != vault-failure ]] ;;
    rollback-smoke-sandbox)
      restored_health_checked=true
      [[ "$scenario" != health-failure ]]
      ;;
    *) fail "unexpected health window: $3" ;;
  esac
}
probe_host() { [[ "$sandbox_slot" == a ]]; }
probe_container_dependencies() {
  if [[ "$1" == id-sandbox-a ]]; then
    restored_dependencies_checked=true
    [[ "$scenario" != dependency-failure ]]
  fi
}
container_ready() { return 0; }
candidate_state_safe() { return 0; }
app_containers_safe() { return 0; }
capture_resources() { return 0; }
sudo() { printf 'healthy\n'; }
compose_stub() {
  [[ "$1:$2" == stop:sandbox-b ]] || fail "unexpected Compose mutation: $*"
  candidate_running=false
}
compose=(compose_stub)

for scenario in rehearsal automatic health-failure dependency-failure vault-failure; do
  STATE_DIR="$test_root/$scenario"
  CONFIG_DIR="$STATE_DIR/config"
  HISTORY_FILE="$STATE_DIR/releases.tsv"
  PENDING_FILE="$STATE_DIR/pending.tsv"
  mkdir -p "$CONFIG_DIR/sandbox/$old_revision"
  printf 'retained policy\n' >"$CONFIG_DIR/sandbox/$old_revision/nginx.conf"
  code=0
  (
    install_rollback_recording
    COMMAND=rehearse
    inject=true
    if [[ "$scenario" == automatic || "$scenario" == vault-failure ]]; then COMMAND=deploy; inject=false; fi
    production_slot=a
    sandbox_slot=a
    candidate_running=false
    restored_health_checked=false
    restored_dependencies_checked=false
    result=0
    deploy_tier sandbox "$inject" || result=$?
    assert_equals "$production_slot" a 'rehearsal never cuts over Production'
    if [[ "$scenario" == vault-failure ]]; then
      assert_equals "$sandbox_slot" b 'failed Vault preflight preserves the route at recovery entry'
      assert_equals "$restored_health_checked" false 'refused rollback never probes a restored route'
    else
      assert_equals "$sandbox_slot" a 'previous Sandbox upstream is restored'
      assert_equals "$restored_health_checked" true 'restored release health is validated'
    fi
    if [[ "$scenario" == rehearsal || "$scenario" == automatic ]]; then
      assert_equals "$restored_dependencies_checked" true 'restored release dependencies are validated'
      assert_equals "$candidate_running" false 'failed candidate is stopped after confirmation'
      [[ ! -e "$PENDING_FILE" ]] || fail 'confirmed rollback clears pending state'
      awk -F '\t' -v from="$new_revision" -v to="$old_revision" '
        NF != 8 || $2 != "rollback" || $3 != "sandbox" || $5 != from || $7 != to { exit 1 }
        END { if (NR != 1) exit 1 }
      ' "$HISTORY_FILE" || fail 'only the confirmed rollback enters release history'
    else
      assert_equals "$candidate_running" true 'unconfirmed rollback preserves both slots'
      [[ -s "$PENDING_FILE" && ! -s "$HISTORY_FILE" ]] || fail 'unconfirmed rollback retains pending state without success history'
    fi
    exit "$result"
  ) >"$STATE_DIR/output" 2>"$STATE_DIR/stderr" || code=$?
  expected_code=1
  expected_result=failed
  expected_mode=rehearsal
  expected_from="$new_revision"
  if [[ "$scenario" == rehearsal ]]; then expected_code=0; fi
  if [[ "$scenario" == automatic || "$scenario" == vault-failure ]]; then expected_mode=automatic; fi
  if [[ "$scenario" == vault-failure ]]; then expected_from=unknown; fi
  if [[ "$scenario" == rehearsal || "$scenario" == automatic ]]; then expected_result=success; fi
  assert_equals "$code" "$expected_code" "$scenario exit status"
  assert_equals "$(wc -l <"$STATE_DIR/rollback-attempts.tsv" | tr -d ' ')" 2 "$scenario records exactly one start and completion"
  assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f5-9)" \
    "$(printf '%s\tsandbox\t%s\t%s\t%s' "$expected_mode" "$expected_from" "$old_revision" "$expected_result")" "$scenario evidence"
  if [[ "$scenario" == rehearsal ]]; then
    assert_contains "$STATE_DIR/output" 'sandbox rollback rehearsal passed' 'confirmed rehearsal reports success'
  else
    assert_lacks "$STATE_DIR/output" 'rehearsal passed' 'failed deployment or recovery never reports a passed rehearsal'
  fi
done

# The first Sandbox release rolls back to disabled rather than to an image.
# Its timing still completes only after withdrawal and shutdown are verified.
for name in rollback rollback_sandbox_to_disabled bootstrap_sandbox cleanup_sandbox_bootstrap check_tier_vault_agents; do
  eval "$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
done
(
  STATE_DIR="$test_root/sandbox-disabled"
  HISTORY_FILE="$STATE_DIR/releases.tsv"
  PENDING_FILE="$STATE_DIR/pending.tsv"
  mkdir -p "$STATE_DIR"
  printf '2026-12-29T00:00:00Z\tdeploy\tsandbox\tdisabled\tdisabled\ta\t%s\timage\n' "$new_revision" >"$HISTORY_FILE"
  install_rollback_recording
  COMMAND=rollback
  production_slot=a
  sandbox_slot=a
  sandbox_enabled=true
  candidate_running=true
  load_sandbox_route_state() { sandbox_routed=true; sandbox_active_slot=a; }
  check_vault_agent() { return 0; }
  stop_sandbox_services() { candidate_running=false; }
  disable_sandbox_config() { sandbox_enabled=false; }
  probe_window() { [[ "$3" == withdraw-sandbox && "$sandbox_routed" == false && "$production_slot" == a ]]; }
  assert_container_count() { [[ "$1" == 1 && "$candidate_running" == false && "$sandbox_enabled" == false ]]; }
  rollback sandbox >"$STATE_DIR/output" || fail 'initial Sandbox release can roll back to disabled'
  [[ ! -e "$PENDING_FILE" ]] || fail 'confirmed Sandbox withdrawal clears pending state'
  assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f5-10)" \
    "$(printf 'manual\tsandbox\t%s\tdisabled\tsuccess\t0' "$new_revision")" 'disabled-Sandbox rollback has confirmed timing and identity'
  assert_contains "$STATE_DIR/output" 'Sandbox disabled rollback confirmed' 'disabled rollback reports confirmation'
)

for scenario in confirmed failed-health failed-withdrawal failed-stop pre-route vault-failure; do
  STATE_DIR="$test_root/bootstrap-$scenario"
  HISTORY_FILE="$STATE_DIR/releases.tsv"
  PENDING_FILE="$STATE_DIR/pending.tsv"
  mkdir -p "$STATE_DIR"
  code=0
  (
    install_rollback_recording
    COMMAND=deploy
    production_slot=a
    sandbox_slot=a
    sandbox_routed=false
    candidate_running=false
    bootstrap_recovery_health_checked=false
    clear_route_state() { return 0; }
    container_revision() { printf '%s\n' "$new_revision"; }
    probe_container_dependencies() { [[ "$scenario" != pre-route ]]; }
    load_sandbox_route_state() { return 0; }
    apply_slots() {
      assert_equals "$1" a 'Sandbox bootstrap recovery preserves Production'
      if [[ "$3" == false ]]; then
        [[ "$scenario" != failed-withdrawal ]] || return 1
        sandbox_routed=false
      else
        sandbox_routed=true
      fi
    }
    probe_window() {
      [[ "$3" != bootstrap-sandbox ]] || return 1
      [[ "$3" == rollback-bootstrap-sandbox && "$sandbox_routed" == false ]] || fail 'unexpected bootstrap recovery health window'
      assert_equals "$candidate_running" false 'withdrawn bootstrap candidate stops before remaining Production health check'
      bootstrap_recovery_health_checked=true
      [[ "$scenario" != failed-health ]]
    }
    compose_stub() {
      [[ "$1:$2" == stop:app-sandbox ]] || fail "unexpected bootstrap Compose mutation: $*"
      [[ "$scenario" != failed-stop ]] || return 1
      candidate_running=false
    }
    compose=(compose_stub)
    result=0
    bootstrap_sandbox || result=$?
    [[ ! -s "$HISTORY_FILE" ]] || fail 'failed Sandbox bootstrap must not enter successful release history'
    if [[ "$scenario" == confirmed || "$scenario" == pre-route || "$scenario" == failed-health ]]; then
      assert_equals "$candidate_running" false 'confirmed cleanup stops the bootstrap candidate'
    else
      assert_equals "$candidate_running" true 'failed withdrawal or stop preserves the bootstrap candidate'
    fi
    if [[ "$scenario" == confirmed || "$scenario" == pre-route ]]; then
      [[ ! -e "$PENDING_FILE" ]] || fail 'confirmed bootstrap cleanup clears pending state'
    else
      [[ -s "$PENDING_FILE" ]] || fail 'unconfirmed bootstrap recovery keeps pending state'
    fi
    if [[ "$scenario" == confirmed || "$scenario" == failed-health ]]; then
      assert_equals "$bootstrap_recovery_health_checked" true 'post-routing bootstrap recovery validates remaining Production health'
    fi
    exit "$result"
  ) >"$STATE_DIR/output" 2>"$STATE_DIR/stderr" || code=$?
  assert_equals "$code" 1 'failed bootstrap never becomes a successful deployment'
  if [[ "$scenario" == pre-route ]]; then
    [[ ! -e "$STATE_DIR/rollback-attempts.tsv" ]] || fail 'pre-routing bootstrap refusal must not fabricate a rollback attempt'
  else
    expected_result=failed
    if [[ "$scenario" == confirmed ]]; then expected_result=success; fi
    assert_equals "$(wc -l <"$STATE_DIR/rollback-attempts.tsv" | tr -d ' ')" 2 'bootstrap recovery has one start and completion'
    assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f5-9)" \
      "$(printf 'automatic\tsandbox\t%s\tdisabled\t%s' "$new_revision" "$expected_result")" "$scenario bootstrap recovery evidence"
  fi
done

# A rehearsal must not silently become a real maintenance deployment on a
# counter-format transition, bypassing the injected failure and recovery.
STATE_DIR="$test_root/rehearsal-format-change"
CONFIG_DIR="$STATE_DIR/config"
HISTORY_FILE="$STATE_DIR/releases.tsv"
PENDING_FILE="$STATE_DIR/pending.tsv"
mkdir -p "$STATE_DIR"
production_slot=a
sandbox_slot=a
COMMAND=rehearse
rate_transition_required() { printf 'true\n'; }
rate_format_cutover() { fail 'rehearsal must not perform a maintenance deployment'; }
if deploy_tier sandbox true >"$STATE_DIR/output" 2>"$STATE_DIR/stderr"; then
  fail 'rehearsal with a rate-format transition must be refused'
fi
assert_equals "$sandbox_slot" a 'refused rehearsal keeps the original Sandbox upstream'
[[ ! -e "$PENDING_FILE" && ! -e "$HISTORY_FILE" && ! -e "$STATE_DIR/rollback-attempts.tsv" ]] ||
  fail 'refused rehearsal must not leave deploy state or fabricated rollback evidence'
assert_contains "$STATE_DIR/stderr" 'rollback rehearsal requires matching rate-counter formats' 'rehearsal refusal explains its boundary'

printf 'blue-green rollback rehearsal spec: confirmed and failed recovery gates pass\n'
