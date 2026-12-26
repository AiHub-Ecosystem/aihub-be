#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../../../.."
if (($# == 0)); then
  for scenario in lock lifecycle counters timeout socket retry helper lock-error smoke diagnostics; do
    bash "$0" "$scenario"
  done
  exit 0
fi
source test/ops/blue-green/blue-green-spec-helpers.sh
source scripts/ops/blue-green/rate-counter-cutover.sh
mkdir -p temp
test_root="$(mktemp -d "$PWD/temp/route-review.XXXXXX")"
trap 'rm -rf -- "$test_root"; rmdir temp 2>/dev/null || true' EXIT
export AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics"
STATE_DIR="$test_root/state"
API_CONFIG="$test_root/api.conf"
SANDBOX_CONFIG="$test_root/sandbox.conf"
NGINX_STAGING="$test_root/staging"
NGINX_HELPER=apply-helper
PENDING_FILE="$STATE_DIR/pending.tsv"
production_slot_a_port=3021 sandbox_slot_a_port=3022
production_host=production.test sandbox_host=sandbox.test sandbox_routed=true
nginx_override_production= nginx_override_sandbox=
mkdir -p "$STATE_DIR" "$NGINX_STAGING"
cp ops/nginx/aihub-api.conf "$API_CONFIG"
cp ops/nginx/sandbox.conf "$SANDBOX_CONFIG"
for name in active_slot slot_for_port slot_for_socket service_for_slot port_for_slot \
  config_source render_config retarget_config slot_scrape_target render_slot_scrape_targets apply_slots load_sandbox_route_state \
  reconcile_sandbox_configuration bootstrap_sandbox; do
  eval "$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
done
socket_dir=
slot_target() { printf '127.0.0.1:%s\n' "$(port_for_slot "$1" "$2")"; }
render_practice_policy() { printf '# unintended practice block\n' >>"$2"; printf 'false\n'; }
sudo() {
  cp "$NGINX_STAGING/aihub-api.conf" "$API_CONFIG"
  if [[ -f "$NGINX_STAGING/sandbox.conf" ]]; then cp "$NGINX_STAGING/sandbox.conf" "$SANDBOX_CONFIG";
  else rm -f "$SANDBOX_CONFIG"; fi
  printf 'AIHUB_HOST_CONFIG_VERSION=4\n'
}
curl() {
  if [[ -s "$test_root/stale-worker" ]]; then
    local remaining
    remaining="$(cat "$test_root/stale-worker")"
    if ((remaining > 0)); then echo "$((remaining - 1))" >"$test_root/stale-worker"; printf 'HTTP/2 200\r\n'; return; fi
  fi
  printf 'HTTP/2 503\r\nRetry-After: 120\r\nX-AIHUB-Route-Withdrawn: true\r\n\r\n{"error":{"code":"AI_SERVICE_UNAVAILABLE","retryable":true}}'
}
probe_host() { return 0; }
sleep() { printf '%s\n' "$*" >>"$test_root/retry-delays"; }

setup_watchdog() {
  export APP_DIR="$test_root/app" HOME="$test_root/home" FIXTURE="$test_root"
  mkdir -p "$APP_DIR/scripts/ops/blue-green" "$HOME" "$test_root/bin"
  cp scripts/ops/blue-green/route-withdrawal.sh "$APP_DIR/scripts/ops/blue-green/"
  cp scripts/ops/blue-green/nginx-upstream.sh "$APP_DIR/scripts/ops/blue-green/"
  cp scripts/ops/host-jobs/restore-fence-guard.sh "$test_root/restore-fence-guard.sh"
  sed "s|/etc/nginx/conf.d/aihub-api.conf|$API_CONFIG|g" scripts/ops/host-jobs/container-watchdog.sh >"$test_root/watchdog.sh"
  cat >"$test_root/bin/sudo" <<'STUB'
#!/usr/bin/env bash
shift
exec "$@"
STUB
  cat >"$test_root/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  ps) printf 'id-app|app-container|app|revision|Up 3 hours (unhealthy)\n' ;;
  restart)
    if [[ "${ASSERT_UNLOCKED:-0}" == 1 ]]; then
      flock -n "$APP_DIR/.aihub-deploy.lock" true || exit 1
    fi
    touch "$FIXTURE/restarted"
    ;;
  inspect)
    if [[ "$3" == '{{.Config.StopTimeout}}' ]]; then printf '30\n';
    else printf '2026-10-19T07:03:16.163648952Z\n'; fi ;;
esac
STUB
  printf '#!/usr/bin/env bash\nexit 0\n' >"$test_root/bin/journalctl"
  cat >"$test_root/bin/curl" <<'STUB'
#!/usr/bin/env bash
echo probe >>"$FIXTURE/probes"
printf '%s' "${HEALTH_CODE:-200}"
STUB
  chmod 755 "$test_root/bin/"*
  export PATH="$test_root/bin:$PATH"
  unset -f sudo curl sleep
}

case "$1" in
  lock)
    if ! command -v flock >/dev/null; then printf 'SKIP review lock proof: requires Linux flock\n'; exit 0; fi
    setup_watchdog
    bash "$test_root/watchdog.sh"
    [[ ! -e "$APP_DIR/.aihub-deploy.lock" ]] || fail 'disabled switches acquired deployment lock'
    printf 'AIHUB_ROUTE_WITHDRAWAL_PRODUCTION_ENABLED=true\n' >"$APP_DIR/.env.production"
    rm "$test_root/restarted"
    ASSERT_UNLOCKED=1 bash "$test_root/watchdog.sh" || fail 'watchdog kept deploy lock during restart'
    [[ -e "$test_root/restarted" ]] || fail 'restart blocked by route lock'
    exec 7>"$APP_DIR/.aihub-deploy.lock"
    flock -n 7
    rm "$test_root/restarted" "$test_root/probes"
    bash "$test_root/watchdog.sh" || fail 'busy deploy lock failed ordinary watchdog work'
    [[ ! -e "$test_root/probes" && -e "$test_root/restarted" ]] || fail 'busy deploy lock must skip only routing'
    exec 7>&-
    acquire_deploy_lock "$test_root/wait-lock"
    (
      exec 8>&-
      acquire_deploy_lock "$test_root/wait-lock" 2 && touch "$test_root/acquired"
    ) &
    contender=$!
    # real-timer-ok: exercise flock waiting for the actual kernel lock holder to release.
    command sleep 0.2
    exec 8>&-
    wait "$contender" || fail 'bounded deployment lock wait did not outlast route step'
    [[ -e "$test_root/acquired" ]] || fail 'waiting command never acquired lock'
    ;;
  lifecycle)
    printf 'a\n' >"$STATE_DIR/route-withdrawn-sandbox"
    printf 'failed 2\n' >"$STATE_DIR/route-probe-sandbox"
    apply_slots a a false
    [[ ! -e "$STATE_DIR/route-withdrawn-sandbox" && ! -e "$STATE_DIR/route-probe-sandbox" ]] || fail 'route removal retained withdrawal state'
    assert_contains "$AIHUB_HOST_JOB_METRICS_DIR/route-withdrawal.prom" 'tier="sandbox"} 0' 'unrouted Sandbox gauge'
    sandbox_enabled=false
    stop_sandbox_services() { :; }
    assert_container_count() { :; }
    echo a >"$STATE_DIR/route-withdrawn-sandbox"
    reconcile_sandbox_configuration
    [[ ! -e "$STATE_DIR/route-withdrawn-sandbox" ]] || fail 'already-unrouted reconciliation retained stale flag'
    echo a >"$STATE_DIR/route-withdrawn-sandbox"
    echo 'failed 2' >"$STATE_DIR/route-probe-sandbox"
    write_pending() { :; }
    capture_resources() { :; }
    clear_pending() { :; }
    compose=(true)
    AIHUB_IMAGE=image
    start_candidate() {
      [[ ! -e "$STATE_DIR/route-withdrawn-sandbox" && ! -e "$STATE_DIR/route-probe-sandbox" ]] || fail 'bootstrap inherited withdrawal'
      touch "$test_root/bootstrap-clean"
      return 1
    }
    assert_fails bootstrap_sandbox
    [[ -e "$test_root/bootstrap-clean" ]] || fail 'bootstrap did not clear state before candidate'
    ;;
  counters)
    for action in withdraw restore; do
      echo 'success 2' >"$STATE_DIR/route-probe-sandbox"
      route_change "$action" sandbox
      [[ ! -e "$STATE_DIR/route-probe-sandbox" ]] || fail "manual $action retained probe counter"
    done
    ;;
  timeout)
    export REAL_TIMEOUT="$(command -v timeout)"
    setup_watchdog
    printf 'AIHUB_ROUTE_WITHDRAWAL_PRODUCTION_ENABLED=true\n' >"$APP_DIR/.env.production"
    mkdir -p "$APP_DIR/.aihub-deploy-state"
    echo 'failed 1' >"$APP_DIR/.aihub-deploy-state/route-probe-production"
    cat >"$test_root/bin/timeout" <<'STUB'
#!/usr/bin/env bash
if [[ "$*" == *blue-green-host.sh* ]]; then
  printf '%s\n' "$*" >"$FIXTURE/route-budget"
  shift 3
  exec "$REAL_TIMEOUT" --signal=TERM --kill-after=0.2s 0.2s "$@"
fi
while [[ "$1" == --* ]]; do shift; done
shift
exec "$@"
STUB
    cat >"$APP_DIR/scripts/ops/blue-green/blue-green-host.sh" <<'STUB'
#!/usr/bin/env bash
trap '' TERM
touch "$FIXTURE/route-started"
# real-timer-ok: keep a real child alive to prove timeout escalation releases its inherited lock.
while :; do sleep 1; done
STUB
    chmod 755 "$test_root/bin/timeout"
    export HEALTH_CODE=000
    assert_fails bash "$test_root/watchdog.sh"
    [[ -e "$test_root/route-started" ]] || fail 'bounded command never started hung helper'
    [[ -e "$test_root/restarted" ]] || fail 'timed out route command blocked restart'
    assert_contains "$test_root/route-budget" '--kill-after=5s 150s' 'route command hard timeout'
    ;;
  socket)
    sed 's#http://127.0.0.1:3022#http://unix:/host/sockets/app-sandbox.sock:#g; s#\.sock:;#.sock;#g' ops/nginx/sandbox.conf >"$SANDBOX_CONFIG"
    grep proxy_pass "$SANDBOX_CONFIG" >"$test_root/upstream-before"
    for action in withdraw restore; do
      route_change "$action" sandbox
      grep proxy_pass "$SANDBOX_CONFIG" >"$test_root/upstream-after"
      cmp "$test_root/upstream-before" "$test_root/upstream-after" || fail "$action retargeted missing socket slot"
      assert_lacks "$SANDBOX_CONFIG" '# unintended practice block' 'route commands preserve practice policy'
    done
    ;;
  retry)
    echo 1 >"$test_root/stale-worker"
    route_change withdraw sandbox || fail 'old nginx worker reverted a good withdrawal'
    assert_contains "$test_root/retry-delays" 1 'bounded smoke delay'
    echo 1 >"$test_root/restore-stale"
    probe_host() {
      if [[ -e "$test_root/restore-stale" ]]; then rm "$test_root/restore-stale"; return 1; fi
    }
    route_change restore sandbox
    echo 99 >"$test_root/stale-worker"
    assert_fails route_change withdraw sandbox
    [[ ! -e "$STATE_DIR/route-withdrawn-sandbox" ]] || fail 'exhausted retries retained new flag'
    ;;
  helper | lock-error)
    setup_watchdog
    printf 'AIHUB_ROUTE_WITHDRAWAL_PRODUCTION_ENABLED=true\n' >"$APP_DIR/.env.production"
    if [[ "$1" == helper ]]; then rm "$APP_DIR/scripts/ops/blue-green/route-withdrawal.sh";
    else mkdir "$APP_DIR/.aihub-deploy.lock"; fi
    assert_fails bash "$test_root/watchdog.sh"
    [[ -e "$test_root/restarted" ]] || fail "$1 failure disabled restarts"
    assert_contains "$AIHUB_HOST_JOB_METRICS_DIR/container-watchdog-failure.prom" 'last_failure_timestamp_seconds' 'failed route setup is recorded'
    assert_contains "$HOME/aihub-container-watchdog.log" 'route_probe_failed' 'route setup failure is logged'
    if [[ "$1" == helper ]]; then
      rm "$test_root/restarted" "$APP_DIR/.env.production"
      assert_fails bash "$test_root/watchdog.sh"
      [[ -e "$test_root/restarted" ]] || fail 'first-rollout missing helper disabled default-off restart'
    fi
    ;;
  smoke)
    eval "$(extract probe_host scripts/ops/blue-green/blue-green-host.sh)"
    echo a >"$STATE_DIR/route-withdrawn-sandbox"
    curl() {
      if [[ "$*" == *' -i '* ]]; then
        printf 'HTTP/2 503\r\nRetry-After: 120\r\nX-AIHUB-Route-Withdrawn: true\r\n\r\n{"error":{"code":"AI_SERVICE_UNAVAILABLE","retryable":true}}'
      else printf '503\t0.001'; fi
    }
    assert_fails probe_host sandbox "$sandbox_host" bootstrap-sandbox
    ;;
  diagnostics)
    code=0
    route_change withdraw invalid 2>"$test_root/stderr" || code=$?
    assert_equals "$code" 2 'invalid tier exit code'
    assert_contains "$test_root/stderr" 'tier must be production or sandbox' 'invalid tier diagnostic'
    echo a >"$STATE_DIR/route-withdrawn-sandbox"
    probe_host() { return 1; }
    cp() {
      [[ "$1" != "$STATE_DIR"/route-change.*/flag ]] || return 1
      command cp "$@"
    }
    if route_change restore sandbox 2>"$test_root/stderr"; then fail 'failed flag restore was accepted'; fi
    assert_contains "$test_root/stderr" 'prior flag could not be restored' 'flag restore error'
    assert_contains "$test_root/stderr" 'snapshot=' 'retained snapshot diagnostic'
    compgen -G "$STATE_DIR/route-change-repair.*/flag" >/dev/null || fail 'flag snapshot was lost'
    ;;
  *) fail "unknown review scenario: $1" ;;
esac
printf 'PASS route review: %s\n' "$1"
