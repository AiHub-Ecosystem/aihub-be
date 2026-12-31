#!/usr/bin/env bash
# Pins #2308 in deploy_tier: downstream (AI Service) connectivity is probed
# before apply_slots switches nginx, so a failed probe leaves the old route
# active; the post-cutover probe and public smoke remain after the switch.
# deploy_tier is lifted out and every host boundary is stubbed.
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repository_root"
test_root="$(mktemp -d)"
trap 'rm -rf -- "$test_root"' EXIT

source test/ops/blue-green/blue-green-spec-helpers.sh

eval "$(extract deploy_tier scripts/ops/blue-green/blue-green-host.sh)"

API_CONFIG="$test_root/api.conf"
SANDBOX_CONFIG="$test_root/sandbox.conf"
STATE_DIR="$test_root/state"
mkdir -p "$STATE_DIR"
AIHUB_IMAGE=candidate-image
AIHUB_SIGNER_IMAGE=candidate-signer-image
candidate_restart_baseline=0
sandbox_routed=false
edge_monitor_failures=""
production_host=api.example.test
sandbox_host=sandbox.example.test
events="$test_root/events"
probe_ok=true
apply_called=false
applied_slot=
rolled_back=false
pending_cleared=false
stopped_service=

active_slot() { printf 'a\n'; }
other_slot() { printf 'b\n'; }
service_for_slot() {
  case "$1:$2" in
    production:a) printf 'app\n' ;;
    production:b) printf 'app-slot-b\n' ;;
    *) fail "unexpected slot $1:$2" ;;
  esac
}
container_id() { printf 'id-%s\n' "$1"; }
container_running() { return 0; }
container_revision() { printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'; }
rate_transition_required() { printf 'false\n'; }
retain_live_nginx() { return 0; }
write_pending() { printf 'probe-order:write_pending\n' >>"$events"; }
clear_pending() { pending_cleared=true; }
start_candidate() { printf 'start_candidate\n' >>"$events"; }
probe_container_dependencies() {
  printf 'probe_container_dependencies %s\n' "$1" >>"$events"
  [[ "$probe_ok" == true ]]
}
apply_slots() {
  printf 'apply_slots %s\n' "$1" >>"$events"
  apply_called=true
  applied_slot="$1"
}
probe_window() { printf 'probe_window %s\n' "$3" >>"$events"; }
container_ready() { return 0; }
candidate_state_safe() { return 0; }
app_containers_safe() { return 0; }
capture_resources() { return 0; }
drain_old_slot() { printf 'drain_old_slot\n' >>"$events"; }
refresh_stopped_app_logging() { return 0; }
retain_release_inputs() { return 0; }
record_release() { printf 'record_release\n' >>"$events"; }
rollback_current_tier() { rolled_back=true; }
compose_stub() {
  printf 'compose %s\n' "$*" >>"$events"
  [[ "$1" == stop ]] || fail "unexpected compose command: $*"
  stopped_service="${2:-}"
}
compose=(compose_stub)
# deploy_tier inspects health only for the post-cutover container_ready stub.
sudo() { printf 'healthy\n'; }

reset_scenario() {
  : >"$events"
  apply_called=false
  applied_slot=
  rolled_back=false
  pending_cleared=false
  stopped_service=
  edge_monitor_failures=""
}

# Failed downstream probe: promotion aborts before the switch.
reset_scenario
probe_ok=false
if deploy_tier production >/dev/null 2>"$test_root/stderr"; then
  fail "deploy with a failed dependency probe must not succeed"
fi
[[ "$apply_called" == false ]] || fail "failed probe must not call apply_slots"
[[ -z "$applied_slot" ]] || fail "old route must stay active on probe failure"
[[ "$rolled_back" == false ]] || fail "nothing switched, so no rollback must run"
assert_equals "$stopped_service" "app-slot-b" "failed candidate is stopped"
[[ "$pending_cleared" == true ]] || fail "pending state must be cleared on abort"
assert_contains "$test_root/stderr" 'dependency probe failed before cutover' "abort names the pre-cutover probe"
[[ "$(grep -c '^probe_container_dependencies' "$events")" -eq 1 ]] || fail "expected exactly one pre-cutover probe"

# Successful probe: existing cutover path continues, probe before apply_slots.
reset_scenario
probe_ok=true
deploy_tier production >/dev/null || fail "deploy with a healthy probe must succeed"
[[ "$apply_called" == true ]] || fail "successful probe must reach apply_slots"
assert_equals "$applied_slot" "b" "candidate slot becomes active"
[[ "$rolled_back" == false ]] || fail "healthy deploy must not roll back"
first_probe="$(grep -n '^probe_container_dependencies' "$events" | head -n 1 | cut -d: -f1)"
apply_line="$(grep -n '^apply_slots' "$events" | head -n 1 | cut -d: -f1)"
[[ -n "$first_probe" && -n "$apply_line" && "$first_probe" -lt "$apply_line" ]] \
  || fail "dependency probe must run before apply_slots"
[[ "$(grep -c '^probe_container_dependencies' "$events")" -eq 2 ]] || fail "post-cutover probe must remain"
assert_contains "$events" 'probe_window cutover-smoke-production' "post-cutover public smoke must remain"

printf 'blue-green cutover spec: dependency probe gates apply_slots\n'

# #2205: Production deploy runs both migrations before either cutover.
eval "$(extract deploy scripts/ops/blue-green/blue-green-host.sh)"
preflight() { :; }
capture_running_app_baseline() { :; }
edge_monitor_start() { :; }
edge_monitor_stop() { :; }
probe_all() { :; }
deploy_tier() { fail 'cutover attempted after migration failure'; }
sandbox_enabled=true
migration_stub() {
  printf '%s\n' "${!#}" >>"$events"
  [[ "${!#}" != "$failed_service" ]]
}
compose=(migration_stub)
for failed_tier in production sandbox; do
  reset_scenario
  failed_service=migrate
  if [[ "$failed_tier" == sandbox ]]; then failed_service=migrate-sandbox; fi
  if deploy production >"$test_root/output" 2>&1; then fail 'migration failure must stop deploy'; fi
  assert_contains "$test_root/output" "$failed_tier migration failed" 'failed migration tier'
  if [[ "$failed_tier" == production ]]; then
    assert_lacks "$events" migrate-sandbox 'Sandbox migration must wait for Production success'
  fi
done
