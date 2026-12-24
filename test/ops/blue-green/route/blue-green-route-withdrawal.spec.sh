#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../../../.."
source test/ops/blue-green/blue-green-spec-helpers.sh
source scripts/ops/blue-green/route-withdrawal.sh
mkdir -p temp
test_root="$(mktemp -d "$PWD/temp/route-withdrawal.XXXXXX")"
trap 'rm -rf -- "$test_root"; rmdir temp 2>/dev/null || true' EXIT
STATE_DIR="$test_root/state"
API_CONFIG="$test_root/api.conf"
SANDBOX_CONFIG="$test_root/sandbox.conf"
METRICS_DIR="$test_root/metrics"
export AIHUB_HOST_JOB_METRICS_DIR="$METRICS_DIR"
mkdir -p "$STATE_DIR" "$METRICS_DIR"
for name in active_slot slot_for_port slot_for_socket service_for_slot \
  port_for_slot config_source render_config retarget_config slot_scrape_target render_slot_scrape_targets apply_slots \
  verify_practice_block load_sandbox_route_state record_release; do
  eval "$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
done
source scripts/ops/blue-green/rate-counter-cutover.sh
production_slot_a_port=3021 sandbox_slot_a_port=3022
production_host=production.test sandbox_host=sandbox.test sandbox_routed=true
nginx_override_production= nginx_override_sandbox=
PENDING_FILE="$STATE_DIR/pending.tsv"
HISTORY_FILE="$STATE_DIR/history.tsv"
PRACTICE_BLOCK_MARKER='# practice-block'
NGINX_STAGING="$test_root/staging"
NGINX_HELPER=apply-helper
mkdir -p "$NGINX_STAGING"
socket_dir=
slot_target() { printf '127.0.0.1:%s\n' "$(port_for_slot "$1" "$2")"; }
render_practice_policy() {
  if route_withdrawn sandbox "$1" || [[ -e "$STATE_DIR/rate-maintenance-sandbox" ]]; then printf 'true\n';
  else printf 'false\n'; fi
}
sudo() {
  shift
  [[ "$1" == "$NGINX_HELPER" ]] || fail "unexpected sudo: $*"
  [[ ! -e "$test_root/reject" ]] || { rm "$test_root/reject"; return 1; }
  cp "$NGINX_STAGING/aihub-api.conf" "$API_CONFIG"
  cp "$NGINX_STAGING/sandbox.conf" "$SANDBOX_CONFIG"
  printf 'AIHUB_HOST_CONFIG_VERSION=4\n'
}
curl() {
  printf '%s\n' "$*" >>"$test_root/curl-calls"
  [[ ! -e "$test_root/smoke-fail" ]] || return 1
  printf 'HTTP/2 503\r\nX-AIHUB-Route-Withdrawn: true\r\nRetry-After: 120\r\n\r\n'
  [[ ! -e "$STATE_DIR/rate-maintenance-sandbox" ]] || printf 'X-AIHUB-Rate-Maintenance: true\r\n'
  printf '{"error":{"code":"AI_SERVICE_UNAVAILABLE","request_id":"test","retryable":true}}'
}
probe_host() { [[ ! -e "$test_root/restore-fail" ]] || return 1; }
cp ops/nginx/aihub-api.conf "$API_CONFIG"
cp ops/nginx/sandbox.conf "$SANDBOX_CONFIG"
route_change withdraw sandbox
assert_equals "$(active_slot sandbox "$SANDBOX_CONFIG")" a 'withdrawal retains active upstream'
assert_contains "$SANDBOX_CONFIG" 'return 503;' 'all paths withdrawn'
assert_contains "$SANDBOX_CONFIG" 'X-AIHUB-Route-Withdrawn true' 'withdrawal header'
assert_contains "$SANDBOX_CONFIG" 'Strict-Transport-Security' 'HSTS retained'
apply_slots b a
assert_contains "$SANDBOX_CONFIG" 'X-AIHUB-Route-Withdrawn true' 'other-tier render retains withdrawal'
verify_practice_block || fail 'withdrawal supersedes practice block verification'
touch "$STATE_DIR/rate-maintenance-sandbox"
apply_slots b a
assert_lacks "$SANDBOX_CONFIG" '@aihub_route_withdrawn' 'maintenance precedence'
assert_contains "$SANDBOX_CONFIG" '@aihub_rate_maintenance' 'maintenance rendered'
rm "$STATE_DIR/rate-maintenance-sandbox"
apply_slots b a
assert_contains "$SANDBOX_CONFIG" '@aihub_route_withdrawn' 'withdrawal returns after maintenance'
touch "$test_root/restore-fail"
assert_fails route_change restore sandbox
assert_contains "$SANDBOX_CONFIG" '@aihub_route_withdrawn' 'failed restore restores route'
assert_equals "$(cat "$STATE_DIR/route-withdrawn-sandbox")" a 'failed restore restores flag'
rm "$test_root/restore-fail"
route_change restore sandbox
assert_lacks "$SANDBOX_CONFIG" '@aihub_route_withdrawn' 'restoration removes block'
for failure in reject smoke-fail; do
  cp "$SANDBOX_CONFIG" "$test_root/before"
  touch "$test_root/$failure"
  assert_fails route_change withdraw sandbox
  cmp "$test_root/before" "$SANDBOX_CONFIG" || fail "$failure did not restore prior policy"
  [[ ! -e "$STATE_DIR/route-withdrawn-sandbox" ]] || fail "$failure retained flag"
  rm -f "$test_root/$failure"
done
route_change withdraw sandbox
apply_slots b b
assert_lacks "$SANDBOX_CONFIG" '@aihub_route_withdrawn' 'replacement slot is not withdrawn'
record_release rollback sandbox a old b new image
[[ ! -e "$STATE_DIR/route-withdrawn-sandbox" ]] || fail 'verified release did not clear flag'
assert_contains "$METRICS_DIR/route-withdrawal.prom" 'aihub_route_withdrawn{tier="sandbox"} 0' 'release updates gauge'

eval "$(extract run_route_command scripts/ops/host-jobs/container-watchdog.sh)"
eval "$(extract watchdog_route_step scripts/ops/host-jobs/container-watchdog.sh)"
eval "$(extract watchdog_routes scripts/ops/host-jobs/container-watchdog.sh)"
acquire_deploy_lock() { :; }
cp ops/nginx/aihub-api.conf "$API_CONFIG"
APP_DIR="$test_root/app"
mkdir -p "$APP_DIR/.aihub-deploy-state"
printf 'AIHUB_ROUTE_WITHDRAWAL_PRODUCTION_ENABLED=true\n' >"$APP_DIR/.env.production"
STATE_DIR="$test_root/watchdog"
mkdir -p "$STATE_DIR"
LOG_FILE="$test_root/watchdog-log"
log_line() { printf '%s\n' "$1" >>"$test_root/watchdog-log"; }
probe_slot_health() {
  printf '%s\n' "$1" >>"$test_root/probes"
  if [[ "$liveness" == up ]]; then printf 'success\n'; return 0; fi
  printf 'failed\n'
  return 1
}
route_command() {
  printf '%s\n' "$*" >>"$test_root/commands"
  printf 'nginx transcript for %s\n' "$*"
  [[ "$route_failure" == false ]] || return 1
  if [[ "$1" == withdraw ]]; then
    echo a >"$APP_DIR/.aihub-deploy-state/route-withdrawn-$2"
    grep -Fq '# aihub-route-withdrawn-begin' "$API_CONFIG" ||
      printf '# aihub-route-withdrawn-begin\n' >>"$API_CONFIG"
  else
    rm -f "$APP_DIR/.aihub-deploy-state/route-withdrawn-$2"
    sed -i '/# aihub-route-withdrawn-begin/d' "$API_CONFIG"
  fi
}
liveness=down route_failure=false status=0
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
[[ ! -e "$test_root/commands" ]] || fail 'first failure withdrew route'
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
assert_contains "$test_root/commands" 'withdraw production' 'second failure withdraws'
liveness=up
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
assert_lacks "$test_root/commands" 'restore production' 'first success keeps withdrawal'
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
assert_contains "$test_root/commands" 'restore production' 'second success restores'
assert_lacks "$test_root/watchdog-log" 'nginx transcript' 'successful route change stays quiet'
rm "$test_root/commands"
for dependency in postgres redis; do
  liveness=up
  watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
  watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
  [[ ! -e "$test_root/commands" ]] || fail "$dependency outage withdrew live slot"
done
liveness=down
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
liveness=up
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
liveness=down
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
[[ ! -e "$test_root/commands" ]] || fail 'nonconsecutive failures withdrew route'
watchdog_routes "$API_CONFIG" "$SANDBOX_CONFIG"
assert_contains "$test_root/commands" 'withdraw production' 'consecutive failure threshold restarts'
assert_lacks "$test_root/probes" sandbox 'disabled Sandbox is not probed'
printf 'PASS route withdrawal state, rendering, rollback, and thresholds\n'
