#!/usr/bin/env bash
# Interrupts the real blue-green CLI at each route-change point and proves the
# next watchdog run reconciles the flag with the live nginx config. Also
# exercises the three probe outcomes (success, failed, unknown).
set -Eeuo pipefail
cd "$(dirname "$0")/../../../.."
if (($# == 0)); then
  for scenario in interrupt probe reconcile repair; do
    bash "$0" "$scenario"
  done
  exit 0
fi
source test/ops/blue-green/blue-green-spec-helpers.sh
mkdir -p temp
test_root="$(mktemp -d "$PWD/temp/route-interrupt.XXXXXX")"
cleanup() {
  [[ -z "${probe_server_pid:-}" ]] || { kill "$probe_server_pid" 2>/dev/null || true; wait "$probe_server_pid" 2>/dev/null || true; }
  pkill -f "$test_root" 2>/dev/null || true
  rm -rf -- "$test_root"
  rmdir temp 2>/dev/null || true
}
trap cleanup EXIT
export AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics"
export HOME="$test_root/home"
export FIXTURE="$test_root"
export PATH="$test_root/bin:$PATH"
TEST_CONFIG="$test_root/api.conf"
TEST_SANDBOX="$test_root/no-sandbox.conf"
STATE_DIR="$test_root/app/.aihub-deploy-state"

setup_app() {
  local app="$test_root/app"
  mkdir -p "$app/scripts/ops/blue-green" "$app/scripts/ops/host-jobs" "$app/ops/nginx" "$app/ops/logs" \
    "$test_root/bin" "$test_root/staging" "$HOME"
  cp scripts/ops/blue-green/blue-green-host.sh scripts/ops/blue-green/rate-counter-cutover.sh \
    scripts/ops/blue-green/route-withdrawal.sh scripts/ops/blue-green/nginx-upstream.sh \
    "$app/scripts/ops/blue-green/"
  cp scripts/ops/host-jobs/restore-fence-guard.sh "$app/scripts/ops/host-jobs/"
  cp ops/nginx/aihub-api.conf ops/nginx/00-aihub-log-format.conf \
    ops/nginx/aihub-access-logrotate "$app/ops/nginx/"
  cp ops/logs/30-aihub-app-logs.conf ops/logs/aihub-app-logrotate "$app/ops/logs/"
  sed -e "s|^readonly API_CONFIG=.*|readonly API_CONFIG='$TEST_CONFIG'|" \
    -e "s|^readonly SANDBOX_CONFIG=.*|readonly SANDBOX_CONFIG='$TEST_SANDBOX'|" \
    -e "s|^readonly NGINX_STAGING=.*|readonly NGINX_STAGING='$test_root/staging'|" \
    -e "s|^readonly NGINX_HELPER=.*|readonly NGINX_HELPER='$test_root/helper'|" \
    "$app/scripts/ops/blue-green/blue-green-host.sh" >"$test_root/host.sh"
  mv "$test_root/host.sh" "$app/scripts/ops/blue-green/blue-green-host.sh"
  chmod 755 "$app/scripts/ops/blue-green/blue-green-host.sh"
  printf '%s\n' 'AIHUB_PRODUCTION_HOST=production.test' 'AIHUB_SANDBOX_ENABLED=false' \
    'AIHUB_ROUTE_WITHDRAWAL_PRODUCTION_ENABLED=true' >"$app/.env.production"
  cat >"$test_root/helper" <<'HELPER'
#!/usr/bin/env bash
[[ ! -e "$FIXTURE/apply-fail" ]] || exit 1
state="$APP_DIR/.aihub-deploy-state"
count="$(cat "$state/apply-count" 2>/dev/null || echo 0)"
count=$((count + 1))
echo "$count" >"$state/apply-count"
point=before-apply
[[ "$count" != 2 ]] || point=rollback-apply
if [[ -e "$state/pause-$point" ]]; then
  touch "$state/paused-$point"
  while [[ -e "$state/pause-$point" ]]; do
    # real-timer-ok: keep the nginx apply boundary alive until the real CLI is signalled.
    sleep 0.1
  done
fi
cp "$FIXTURE/staging/aihub-api.conf" "$FIXTURE/api.conf"
printf 'AIHUB_HOST_CONFIG_VERSION=4\n'
HELPER
  cat >"$test_root/bin/sudo" <<'STUB'
#!/usr/bin/env bash
shift
exec "$@"
STUB
  cat >"$test_root/bin/curl" <<'STUB'
#!/usr/bin/env bash
headers=0
for argument in "$@"; do [[ "$argument" != -i ]] || headers=1; done
case "${*: -1}" in
  http://127.0.0.1:*)
    [[ ! -e "$FIXTURE/health-fail" ]] || { printf '000'; exit 28; }
    if [[ "$*" == *'{time_total}'* ]]; then printf '200\t0.001'; else printf '200'; fi
    exit 0
    ;;
esac
withdrawn=0
grep -Fq '# aihub-route-withdrawn-begin' "$FIXTURE/api.conf" 2>/dev/null && withdrawn=1
[[ ! -e "$FIXTURE/smoke-fail" ]] || withdrawn=0
if [[ "$headers" == 1 ]]; then
  if [[ "$withdrawn" == 1 ]]; then
    printf 'HTTP/2 503\r\nRetry-After: 120\r\nX-AIHUB-Route-Withdrawn: true\r\n\r\n{"error":{"code":"AI_SERVICE_UNAVAILABLE","retryable":true}}'
  else
    printf 'HTTP/2 200\r\n\r\n'
  fi
else
  if [[ "$withdrawn" == 1 || -e "$FIXTURE/health-fail" ]]; then printf '503'; else printf '200'; fi
  [[ "$*" != *'{time_total}'* ]] || printf '\t0.001'
fi
STUB
  cat >"$test_root/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *status=running*) [[ ! -e "$FIXTURE/probe-docker-fail" ]] && printf 'id-app\n' ;;
  *'--format'*'{{.ID}}|{{.Names}}'*) printf 'id-app|aihub-production-app-1|app|revision|Up 3 hours (healthy)\n' ;;
  exec*)
    if [[ -e "$FIXTURE/probe-exec-fail" ]]; then printf 'failed\n'; else printf 'success\n'; fi
    ;;
  *) : ;;
esac
STUB
  printf '#!/usr/bin/env bash\nexit 0\n' >"$test_root/bin/journalctl"
  chmod 755 "$test_root/helper" "$test_root/bin/"*
  cp scripts/ops/host-jobs/restore-fence-guard.sh "$test_root/restore-fence-guard.sh"
  sed "s|/etc/nginx/conf.d/aihub-api.conf|$TEST_CONFIG|g" \
    scripts/ops/host-jobs/container-watchdog.sh >"$test_root/watchdog.sh"
  export APP_DIR="$app"
}

reset_state() {
  rm -rf -- "$STATE_DIR"
  mkdir -p "$STATE_DIR"
  cp ops/nginx/aihub-api.conf "$TEST_CONFIG"
  rm -f "$test_root/smoke-fail" "$test_root/probe-docker-fail" "$test_root/probe-exec-fail" \
    "$test_root/health-fail" "$test_root/apply-fail"
}

wait_for_file() {
  local attempt
  for attempt in {1..100}; do
    [[ ! -e "$1" ]] || return 0
    # real-timer-ok: poll the real CLI until it reaches the injected pause point.
    command sleep 0.1
  done
  fail "timed out waiting for $1"
}

interrupt_run() {
  local action="$1" signal="$2" point="$3" pid
  rm -f "$STATE_DIR/paused-$point"
  rm -f "$STATE_DIR/apply-count"
  touch "$STATE_DIR/pause-$point"
  setsid bash "$APP_DIR/scripts/ops/blue-green/blue-green-host.sh" "$action" production &
  pid=$!
  wait_for_file "$STATE_DIR/paused-$point"
  kill -"$signal" -- "-$pid"
  wait "$pid" 2>/dev/null || true
  rm -f "$STATE_DIR/pause-$point"
  [[ "$signal" != TERM ]] || no_snapshots "TERM during $point"
}

run_watchdog() {
  bash "$test_root/watchdog.sh"
}

no_snapshots() {
  if compgen -G "$STATE_DIR/route-change.*" >/dev/null; then
    fail "$1 left route-change snapshot"
  fi
}

assert_metric_withdrawn() {
  assert_contains "$AIHUB_HOST_JOB_METRICS_DIR/route-withdrawal.prom" \
    'aihub_route_withdrawn{tier="production"} 1' 'metric published before interruption'
  record_route_metrics "$STATE_DIR" "$TEST_CONFIG" "$TEST_SANDBOX"
  assert_contains "$AIHUB_HOST_JOB_METRICS_DIR/route-withdrawal.prom" \
    'aihub_route_withdrawn{tier="production"} 1' 'live withdrawal gauge'
}

check_converged_withdraw() {
  run_watchdog
  assert_contains "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'interrupted withdrawal reapplied'
  [[ -e "$STATE_DIR/route-withdrawn-production" ]] || fail 'interrupted withdrawal lost flag'
  no_snapshots "$1"
  run_watchdog
  run_watchdog
  if grep -Fq '# aihub-route-withdrawn-begin' "$TEST_CONFIG"; then
    cat "$STATE_DIR/route-probe-production" >&2 || true
    cat "$HOME/aihub-container-watchdog.log" >&2 || true
  fi
  assert_lacks "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'two successes restored'
  [[ ! -e "$STATE_DIR/route-withdrawn-production" ]] || fail 'restored flag remains'
}

check_converged_restore() {
  run_watchdog
  assert_lacks "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'interrupted restore completed'
  [[ ! -e "$STATE_DIR/route-withdrawn-production" ]] || fail 'restored flag remains'
  no_snapshots "$1"
}

interrupt_apply() {
  local signal="$1"
  reset_state
  interrupt_run withdraw "$signal" before-apply
  [[ -e "$STATE_DIR/route-withdrawn-production" ]] || fail 'withdraw flag not set before apply'
  assert_metric_withdrawn
  assert_contains "$TEST_CONFIG" 'proxy_pass' 'live config still serves'
  check_converged_withdraw "kill during withdraw apply with $signal"
}

interrupt_restore() {
  local signal="$1"
  reset_state
  bash "$APP_DIR/scripts/ops/blue-green/blue-green-host.sh" withdraw production
  interrupt_run restore "$signal" before-apply
  [[ ! -e "$STATE_DIR/route-withdrawn-production" ]] || fail 'restore flag not cleared'
  assert_contains "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'live config still withdrawn'
  assert_metric_withdrawn
  check_converged_restore "kill during restore apply with $signal"
}

interrupt_rollback() {
  local signal="$1"
  reset_state
  touch "$test_root/smoke-fail"
  interrupt_run withdraw "$signal" rollback-apply
  [[ ! -e "$STATE_DIR/route-withdrawn-production" ]] || fail 'rollback flag restore not reached'
  assert_contains "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'rollback did not apply'
  assert_metric_withdrawn
  rm -f "$test_root/smoke-fail"
  check_converged_restore "kill during rollback apply with $signal"
}

probe_outcomes() {
  local out status
  printf 'proxy_pass http://127.0.0.1:3021;\n' >"$TEST_CONFIG"
  curl() { printf '%s' "${PROBE_CODE:-200}"; return "${PROBE_STATUS:-0}"; }
  PROBE_CODE=200 PROBE_STATUS=0
  out="$(probe_slot_health production "$TEST_CONFIG")"
  assert_equals "$out" success 'port success outcome'
  PROBE_CODE=204
  out="$(probe_slot_health production "$TEST_CONFIG")"
  assert_equals "$out" success 'any 2xx is healthy'
  PROBE_CODE=503 PROBE_STATUS=0
  status=0
  out="$(probe_slot_health production "$TEST_CONFIG")" || status=$?
  assert_equals "$out" failed 'port failed outcome'
  assert_equals "$status" 1 'port failed status'
  PROBE_CODE=000 PROBE_STATUS=127
  status=0
  out="$(probe_slot_health production "$TEST_CONFIG")" || status=$?
  assert_equals "$out" unknown 'missing curl is unknown'
  assert_equals "$status" 2 'unknown status'
  printf 'proxy_pass http://unix:/host/sockets/app-sandbox.sock;\n' >"$TEST_CONFIG"
  probe_bin="$test_root/probe-bin"
  mkdir -p "$probe_bin"
  cat >"$probe_bin/sudo" <<'STUB'
#!/usr/bin/env bash
shift
if [[ "$1" == docker && "$2" == ps ]]; then
  case "${PROBE_DOCKER:-ok}" in
    error) exit 1 ;;
    hang)
      # real-timer-ok: exercise the outer Docker enumeration deadline against a hung helper.
      sleep 20
      ;;
    missing | exited | restarting) exit 0 ;;
  esac
  printf 'id-app\n'
  exit 0
fi
if [[ "$1" == docker && "$2" == exec ]]; then
  if [[ "${PROBE_HTTP:-}" == hang ]]; then
    # real-timer-ok: distinguish a hung Docker exec from the application's own five-second probe.
    sleep 20
  fi
  [[ "${PROBE_EXEC:-0}" == 0 ]] || exit "$PROBE_EXEC"
  if [[ "${PROBE_HTTP:-}" == real ]]; then
    shift 3
    exec "$1" --require "$FIXTURE/probe-http.cjs" "${@:2}"
  fi
  printf '%s\n' "${PROBE_OUTCOME:-success}"
  exit 0
fi
exit 9
STUB
  chmod 755 "$probe_bin/sudo"
  PATH="$probe_bin:$PATH"
  export PROBE_EXEC PROBE_DOCKER PROBE_OUTCOME PROBE_HTTP
  PROBE_DOCKER=ok PROBE_EXEC=0
  out="$(probe_slot_health sandbox "$TEST_CONFIG")"
  assert_equals "$out" success 'socket success outcome'
  PROBE_OUTCOME=failed
  status=0
  out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
  assert_equals "$out" failed 'socket non-2xx outcome'
  assert_equals "$status" 1 'socket non-2xx status'
  for PROBE_EXEC in 1 3 124 137; do
    status=0
    out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
    assert_equals "$out" unknown "Docker/sudo/outer deadline error $PROBE_EXEC is unknown"
    assert_equals "$status" 2 'infrastructure error status'
  done
  PROBE_DOCKER=error PROBE_EXEC=0
  status=0
  out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
  assert_equals "$out" unknown 'docker error is unknown'
  assert_equals "$status" 2 'docker error status'
  for PROBE_DOCKER in missing exited restarting; do
    status=0
    out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
    assert_equals "$out" failed "$PROBE_DOCKER container is failed"
    assert_equals "$status" 1 'unavailable container status'
  done
  assert_contains scripts/ops/blue-green/route-withdrawal.sh \
    'kill-after=1s 8s' 'outer deadline longer than probe'
  assert_contains scripts/ops/blue-green/route-withdrawal.sh \
    'setTimeout(() => finish("failed"), 5000)' 'probe own deadline'
  cat >"$test_root/probe-http.cjs" <<'NODE'
const fs = require('node:fs');
const http = require('node:http');
const get = http.get;
http.get = (options, callback) => get({host: '127.0.0.1', port: Number(fs.readFileSync(`${process.env.FIXTURE}/probe-port`)), path: options.path}, callback);
NODE
  cat >"$test_root/probe-server.cjs" <<'NODE'
const fs = require('node:fs');
const http = require('node:http');
const server = http.createServer((request, response) => {
  if (fs.existsSync(`${process.env.FIXTURE}/probe-hung`)) return;
  response.writeHead(503);
  response.end();
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(`${process.env.FIXTURE}/probe-port`, String(server.address().port)));
NODE
  node "$test_root/probe-server.cjs" &
  probe_server_pid=$!
  wait_for_file "$test_root/probe-port"
  PROBE_DOCKER=ok PROBE_EXEC=0 PROBE_HTTP=real
  status=0
  out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
  assert_equals "$out:$status" failed:1 'real HTTP non-2xx probe is failed'
  touch "$test_root/probe-hung"
  status=0
  out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
  assert_equals "$out:$status" failed:1 'real application deadline expires before outer deadline'
  PROBE_HTTP=hang
  status=0
  out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
  assert_equals "$out:$status" unknown:2 'real Docker exec outer deadline is unknown'
  PROBE_DOCKER=hang PROBE_HTTP=
  status=0
  out="$(probe_slot_health sandbox "$TEST_CONFIG")" || status=$?
  assert_equals "$out:$status" unknown:2 'real Docker enumeration outer deadline is unknown'
  kill "$probe_server_pid"
  wait "$probe_server_pid" 2>/dev/null || true
  probe_server_pid=
  unset PROBE_EXEC PROBE_DOCKER PROBE_OUTCOME PROBE_HTTP
  unset -f sudo curl timeout
  PATH="${PATH#"$probe_bin:"}"
}

watchdog_unknown() {
  setup_app
  printf 'proxy_pass http://unix:/host/sockets/app.sock;\n' >"$TEST_CONFIG"
  mkdir -p "$STATE_DIR"
  printf 'failed 1\n' >"$STATE_DIR/route-probe-production"
  touch "$test_root/probe-docker-fail"
  if run_watchdog; then
    cat "$HOME/aihub-container-watchdog.log" >&2 || true
    fail 'unknown probe did not fail the run'
  fi
  assert_equals "$(cat "$STATE_DIR/route-probe-production")" "failed 1" 'unknown probe kept counters'
  assert_lacks "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'unknown probe withdrew'
  assert_contains "$HOME/aihub-container-watchdog.log" 'route_probe_unknown tier=production' \
    'unknown probe logged'
  assert_contains "$AIHUB_HOST_JOB_METRICS_DIR/container-watchdog-failure.prom" \
    'last_failure_timestamp_seconds' 'unknown probe recorded job failure'
  rm -f "$test_root/probe-docker-fail"
}

watchdog_failed() {
  local calls
  setup_app
  printf 'proxy_pass http://unix:/host/sockets/app.sock;\n' >"$TEST_CONFIG"
  mkdir -p "$STATE_DIR"
  cat >"$APP_DIR/scripts/ops/blue-green/blue-green-host.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FIXTURE/route-calls"
exit 1
STUB
  chmod 755 "$APP_DIR/scripts/ops/blue-green/blue-green-host.sh"
  touch "$test_root/probe-exec-fail"
  printf 'failed 1\n' >"$STATE_DIR/route-probe-production"
  if run_watchdog; then fail 'failed probe did not report the failed route command'; fi
  assert_equals "$(cat "$STATE_DIR/route-probe-production")" "failed 2" 'failed probe advanced counter'
  assert_contains "$test_root/route-calls" 'withdraw production' 'failed threshold withdrew'
}

case "$1" in
  interrupt)
    setup_app
    for signal in TERM KILL; do
      interrupt_apply "$signal"
      interrupt_restore "$signal"
      interrupt_rollback "$signal"
    done
    printf 'PASS route interrupt convergence for TERM and KILL\n'
    ;;
  probe)
    setup_app
    probe_outcomes
    watchdog_unknown
    setup_app
    watchdog_failed
    printf 'PASS probe outcomes success failed unknown\n'
    ;;
  reconcile)
    setup_app
    reset_state
    bash "$APP_DIR/scripts/ops/blue-green/blue-green-host.sh" withdraw production
    rm "$STATE_DIR/route-withdrawn-production"
    touch "$test_root/health-fail"
    run_watchdog || fail 'reconciliation incorrectly requires healthy upstream'
    assert_lacks "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'reconciliation follows cleared flag'
    [[ ! -e "$STATE_DIR/route-probe-production" ]] || fail 'reconcile probed in the same run'
    run_watchdog
    assert_equals "$(cat "$STATE_DIR/route-probe-production")" 'failed 1' 'first failed probe follows reconciliation'
    run_watchdog
    assert_contains "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'second failed probe withdraws'
    reset_state
    echo a >"$STATE_DIR/route-withdrawn-production"
    echo 'failed 1' >"$STATE_DIR/route-probe-production"
    touch "$test_root/health-fail"
    run_watchdog
    assert_equals "$(cat "$STATE_DIR/route-probe-production")" 'failed 1' 'reconcile left the probe history alone'
    run_watchdog
    assert_equals "$(cat "$STATE_DIR/route-probe-production")" 'failed 2' 'reconciliation preserves the probe history'
    reset_state
    echo b >"$STATE_DIR/route-withdrawn-production"
    run_watchdog
    [[ ! -e "$STATE_DIR/route-withdrawn-production" ]] || fail 'stale slot flag remains'
    assert_lacks "$TEST_CONFIG" '# aihub-route-withdrawn-begin' 'stale slot flag did not withdraw'
    assert_contains "$HOME/aihub-container-watchdog.log" 'route_flag_stale tier=production' \
      'stale slot flag logged'
    assert_contains "$AIHUB_HOST_JOB_METRICS_DIR/route-withdrawal.prom" \
      'aihub_route_withdrawn{tier="production"} 0' 'stale slot flag cleared the gauge'
    reset_state
    echo a >"$STATE_DIR/route-withdrawn-production"
    touch "$STATE_DIR/rate-maintenance-production"
    source scripts/ops/blue-green/rate-counter-cutover.sh
    render_rate_maintenance production "$TEST_CONFIG"
    route_state_mismatch "$STATE_DIR" production "$TEST_CONFIG" && fail 'maintenance is not a withdrawal mismatch'
    reset_state
    mkdir "$STATE_DIR/route-change.reboot"
    echo "$$" >"$STATE_DIR/route-change.reboot/pid"
    run_watchdog
    no_snapshots 'reboot with reused process ID'
    printf 'PASS reconciliation before probes, maintenance precedence, and reboot cleanup\n'
    ;;
  repair)
    setup_app
    reset_state
    echo a >"$STATE_DIR/route-withdrawn-production"
    touch "$test_root/apply-fail"
    if run_watchdog; then
      cat "$HOME/aihub-container-watchdog.log" >&2 || true
      ls -la "$STATE_DIR" >&2 || true
      fail 'failed reconcile did not fail the run'
    fi
    assert_contains "$HOME/aihub-container-watchdog.log" 'prior routing could not be restored' \
      'repair message reached the watchdog log'
    assert_contains "$HOME/aihub-container-watchdog.log" 'snapshot=' 'repair snapshot named'
    compgen -G "$STATE_DIR/route-change-repair.*" >/dev/null || fail 'repair snapshot was not kept'
    rm -f "$test_root/apply-fail"
    run_watchdog
    compgen -G "$STATE_DIR/route-change-repair.*" >/dev/null || fail 'stale cleanup removed repair snapshot'
    bash "$APP_DIR/scripts/ops/blue-green/blue-green-host.sh" status
    compgen -G "$STATE_DIR/route-change-repair.*" >/dev/null || fail 'status removed repair snapshot'
    printf 'PASS failed rollback output logged and repair snapshot retained\n'
    ;;
  *) fail "unknown scenario: $1" ;;
esac
