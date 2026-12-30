#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../../.."
source test/ops/blue-green/blue-green-spec-helpers.sh
source scripts/ops/blue-green/rate-counter-cutover.sh
STATE_DIR="$(mktemp -d)"
nginx_id=
cleanup() {
  [[ -z "$nginx_id" ]] || docker rm -f "$nginx_id" >/dev/null
  rm -rf -- "$STATE_DIR"
}
trap cleanup EXIT

sudo() { printf '%s\n' "${format_label:-}"; }
format_label=
assert_equals "$(rate_counter_format legacy)" 1 'unlabelled legacy format'
format_label=2
assert_equals "$(rate_counter_format current)" 2 'API-key hash format'
format_label=3
assert_equals "$(rate_counter_format current)" 3 'Organization hash format'
format_label=garbage
assert_fails rate_counter_format unknown
AIHUB_RATE_FORMAT_MAINTENANCE=false
assert_rate_transition_allowed production 1 1 || fail 'same-format blue-green'
assert_fails assert_rate_transition_allowed production 1 2
assert_fails assert_rate_transition_allowed production 2 3
assert_fails assert_rate_transition_allowed sandbox 2 1
AIHUB_RATE_FORMAT_MAINTENANCE=true
assert_rate_transition_allowed production 1 2 || fail 'explicit maintenance'
assert_rate_transition_allowed production 2 3 || fail 'Organization counter maintenance'
assert_rate_transition_allowed production 3 2 || fail 'rollback counter maintenance'

# One request can still reach an old nginx worker after the gate reload.
curl() {
  local count_file="$STATE_DIR/reload-attempts" n=0
  [[ -f "$count_file" ]] && n="$(cat "$count_file")"
  printf '%s\n' "$((n + 1))" >"$count_file"
  if (( n == 0 )); then printf 'HTTP/1.1 404 Not Found\r\n'
  else printf 'HTTP/1.1 503 Service Temporarily Unavailable\r\nX-AIHUB-Rate-Maintenance: true\r\n'; fi
}
sleep() { :; }
production_host=api.test
verify_rate_maintenance production || fail 'stale worker recovered on retry'
assert_equals "$(cat "$STATE_DIR/reload-attempts")" 3 'one stale response then both gated paths'
curl() {
  local count_file="$STATE_DIR/reload-attempts" n=0
  [[ -f "$count_file" ]] && n="$(cat "$count_file")"
  printf '%s\n' "$((n + 1))" >"$count_file"
  printf 'HTTP/1.1 404 Not Found\r\n'
}
: >"$STATE_DIR/reload-attempts"
assert_fails verify_rate_maintenance production
assert_equals "$(cat "$STATE_DIR/reload-attempts")" 5 'retry window is bounded'
unset -f curl sleep

# The wait consumes observed Redis timestamps, never the application wall clock.
rate_redis_time() {
  local value
  value="$(head -n 1 "$STATE_DIR/times")"
  tail -n +2 "$STATE_DIR/times" >"$STATE_DIR/times.next"
  mv "$STATE_DIR/times.next" "$STATE_DIR/times"
  [[ "$value" != failed ]] || return 1
  printf '%s\n' "$value"
}
sleep() { :; }
printf '%s\n' 1800000000000 1800000119999 failed >"$STATE_DIR/times"
assert_fails wait_rate_counter_expiry candidate
printf '%s\n' 1800000000000 1800000060000 1800000059999 >"$STATE_DIR/times"
assert_fails wait_rate_counter_expiry candidate
printf '%s\n' 1800000000000 1800000119999 1800000120000 >"$STATE_DIR/times"
wait_rate_counter_expiry candidate || fail 'full Redis interval accepted'
assert_equals "$(cat "$STATE_DIR/times")" '' 'wait consumed full interval'
unset -f sleep

# Drive the actual deploy/rollback entry points. Stubs model host boundaries;
# admission can reopen only with no old writer and a verified elapsed interval.
for name in deploy_tier rollback record_rollback_attempt start_rollback_record finish_rollback_record check_tier_vault_agents; do
  eval "$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
done
API_CONFIG=api.conf
SANDBOX_CONFIG=sandbox.conf
PENDING_FILE="$STATE_DIR/pending.tsv"
HISTORY_FILE="$STATE_DIR/history.tsv"
DEPLOY_ENV="$STATE_DIR/deploy.env"
new_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
old_sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
# Separate from rate_format_cutover's `local old_sha` (dynamic scoping in bash).
rollback_target_sha="$old_sha"
rollback_nginx_config=retained.conf
rollback_compose_file=retained.yml
sandbox_routed=true
sandbox_enabled=true
nginx_override_production=
nginx_override_sandbox=
candidate_restart_baseline=0
skip_candidate_pull=false
active_slot() { printf 'a\n'; }
other_slot() { printf 'b\n'; }
service_for_slot() { printf '%s-%s\n' "$1" "$2"; }
container_id() { printf '%s\n' "$1"; }
container_running() { [[ "$running" == true ]]; }
container_revision() { [[ "$1" == production-b && "$failure" != wrong_revision ]] && printf '%s\n' "$rollback_target_sha" || printf '%s\n' "$new_sha"; }
ensure_local_image() { :; }
rate_counter_format() { [[ "$1" != image && !( "$candidate" == true && "$1" == production-b ) ]] && printf '%s\n' "$FORMAT_OUT" || printf '%s\n' "$FORMAT_IN"; }
verify_container_release_identity() {
  local id="$1" expected_sha="$2" expected_image="$3"
  [[ "$(sudo -n docker inspect --format '{{.Config.Image}}' "$id")" == "$expected_image" ]] || return 1
  [[ "$(container_revision "$id")" == "$expected_sha" ]] || return 1
  printf '%s\n' "$expected_image"
}
retain_live_nginx() { :; }
write_pending() { touch "$PENDING_FILE"; }
clear_pending() { rm "$PENDING_FILE"; }
retain_release_inputs() { [[ "$failure" != retain ]]; }
record_release() { [[ "$failure" != history ]]; }
write_app_logging_override() { :; }
load_sandbox_route_state() { :; }
check_vault_agent() { :; }
compose_override_supported() { :; }
select_rollback_inputs() { :; }
rollback_image() { printf 'image\n'; }
snapshot_live_configs() { :; }
image_env_written=false
write_image_env() { image_env_written=true; }
write_app_logging_override() { :; }
compose_stub() {
  [[ "$1" == stop ]] || fail 'unexpected compose command'
  [[ "$gated" == true ]] || fail 'writer stopped before gate was verified'
  [[ "$failure" != stop ]] || return 1
  running=false
}
sudo() {
  if [[ "$*" == *"docker compose"* ]]; then compose_stub stop "${!#}"; return; fi
  if [[ "$*" == *Config.Image* ]]; then
    [[ "$failure" != wrong_image ]] && printf 'image\n' || printf 'unexpected\n'
    return
  fi
  [[ "$failure" != writer ]] || { printf 'running 0\n'; return; }
  printf 'exited 0\n'
}
verify_rate_maintenance() {
  [[ "$gated" == true && -e "$STATE_DIR/rate-maintenance-production" ]] || return 1
  [[ "$failure" != gate ]]
}
start_candidate() {
  [[ "$running" == false && "$gated" == true ]] || fail 'candidate overlaps an outgoing writer'
  candidate=true
  [[ "$failure" != candidate ]]
}
wait_rate_counter_expiry() {
  [[ "$running" == false && "$candidate" == true ]] || fail 'wait started before final writer stopped'
  [[ "$failure" != time ]] || return 1
  SECONDS=$((SECONDS + 120))
  elapsed=true
}
probe_container_dependencies() { [[ "$failure" != dependencies ]]; }
candidate_state_safe() { [[ "$failure" != verification ]]; }
app_containers_safe() { [[ "$failure" != restarted_writer ]]; }
probe_all() { [[ "$gated" == true ]]; }
apply_slots() {
  if [[ -e "$STATE_DIR/rate-maintenance-production" ]]; then
    gated=true
    return 0
  fi
  [[ "$running" == false && "$elapsed" == true && "$candidate" == true ]] || fail 'unsafe reopening'
  [[ "$failure" != reopen ]] || return 1
  gated=false
  opened=true
}
for action in deploy rollback; do
  for failure in none gate stop writer candidate wrong_image wrong_revision time dependencies verification restarted_writer reopen retain history; do
    [[ "$action:$failure" != rollback:retain ]] || continue
    [[ "$action:$failure" != deploy:wrong_revision ]] || continue
    rm -f "$STATE_DIR/rate-maintenance-production" "$PENDING_FILE"
    AIHUB_IMAGE=image
    compose=(compose_stub)
    running=true candidate=false elapsed=false gated=false opened=false
    image_env_written=false
    if [[ "$action" == deploy ]]; then FORMAT_OUT=2 FORMAT_IN=3; else FORMAT_OUT=3 FORMAT_IN=2; fi
    printf 'now\tdeploy\tproduction\tb\t%s\ta\t%s\timage\n' "$old_sha" "$new_sha" >"$HISTORY_FILE"
    if [[ "$action" == deploy ]]; then command=(deploy_tier production); else command=(rollback production); fi
    AIHUB_RATE_FORMAT_MAINTENANCE=false
    assert_fails "${command[@]}"
    [[ "$opened" == false && "$running" == true ]] || fail 'unguarded entrypoint changed serving state'
    if [[ "$action" == rollback && "$image_env_written" == true ]]; then
      fail 'unguarded rollback changed the deployment image'
    fi
    AIHUB_RATE_FORMAT_MAINTENANCE=true
    if [[ "$failure" == none ]]; then
      "${command[@]}" || fail "$action should complete"
      [[ "$opened" == true && "$gated" == false && ! -e "$PENDING_FILE" ]] || fail 'successful transition did not reopen'
      if [[ "$action" == rollback ]]; then
        assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f5-10)" \
          "$(printf 'manual\tproduction\t%s\t%s\tsuccess\t0' "$new_sha" "$old_sha")" 'guarded rate-format rollback records confirmed timing and identity'
        (( $(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f4) >= 120 )) || fail 'rollback elapsed time excludes its simulated maintenance wait'
      fi
    else
      assert_fails "${command[@]}"
      [[ "$gated" == true && -e "$STATE_DIR/rate-maintenance-production" ]] || fail "$action/$failure left gate open"
    fi
  done
done

# With Sandbox disabled there is deliberately no running baseline after drain.
(
  eval "$(extract prepare_candidate scripts/ops/blue-green/blue-green-host.sh)"
  capture_running_app_baseline() { return 1; }
  save_service_logs() { :; }
  assert_container_count() { :; }
  wait_service_ready() { :; }
  capture_resources() { :; }
  container_id() { printf ''; }
  compose_stub() { :; }
  compose=(compose_stub)
  touch "$STATE_DIR/rate-maintenance-production"
  prepare_candidate production-b 1 false || fail 'single-tier maintenance cannot start'
  AIHUB_RATE_FORMAT_MAINTENANCE=false
  assert_fails prepare_candidate production-b 1 false
)

if [[ "${RATE_FORMAT_REQUIRE_RUNTIME:-0}" != 1 ]]; then
  printf 'PASS (set RATE_FORMAT_REQUIRE_RUNTIME=1 for real nginx HTTP proof)\n'
  exit 0
fi
# Restore the real renderer, which is exercised against nginx rather than text.
source scripts/ops/blue-green/rate-counter-cutover.sh
cat >"$STATE_DIR/production.conf" <<'NGINX'
server {
    listen 80;
    server_name production.test;
    add_header Strict-Transport-Security "max-age=15552000" always;
    location / { return 200 'serving'; }
}
NGINX
cat >"$STATE_DIR/sandbox.conf" <<'NGINX'
server {
    listen 80;
    server_name sandbox.test;
    location / { return 200 'other tier'; }
}
NGINX
touch "$STATE_DIR/rate-maintenance-production"
render_rate_maintenance production "$STATE_DIR/production.conf"
render_rate_maintenance sandbox "$STATE_DIR/sandbox.conf"
maintenance_block="$(sed -n '/# aihub-rate-maintenance-begin/,/# aihub-rate-maintenance-end/p' "$STATE_DIR/production.conf")"
[[ "$maintenance_block" == *'add_header Strict-Transport-Security "max-age=15552000" always;'* ]] ||
  fail 'maintenance location preserves the server HSTS policy'
{ printf 'events {}\nhttp {\n'; cat "$STATE_DIR/production.conf" "$STATE_DIR/sandbox.conf"; printf '}\n'; } >"$STATE_DIR/nginx.conf"
bind_dir="$STATE_DIR"
if command -v cygpath >/dev/null; then bind_dir="$(cygpath -w "$STATE_DIR")"; fi
nginx_id="$(MSYS_NO_PATHCONV=1 docker run -d --mount "type=bind,src=$bind_dir/nginx.conf,dst=/etc/nginx/nginx.conf,readonly" -p 127.0.0.1::80 nginx:1.28.3-alpine)"
port="$(docker port "$nginx_id" 80/tcp | sed 's/.*://')"
for attempt in {1..50}; do
  curl -s --max-time 1 -H 'Host: production.test' "http://127.0.0.1:$port/health" >/dev/null && break
  sleep 0.1
done
for path in /v1/auth/session /v1/ielts/writing/task1/grade /metrics /unknown /v1/%2e%2e/business; do
  code="$(curl --path-as-is -s -X POST -H 'Authorization: Bearer test' -H 'X-Api-Key: test' -D "$STATE_DIR/headers" -o "$STATE_DIR/body" -w '%{http_code}' -H 'Host: production.test' "http://127.0.0.1:$port$path")"
  assert_equals "$code" 503 "maintenance $path"
  assert_contains "$STATE_DIR/headers" 'Retry-After: 120' 'retry header'
  assert_contains "$STATE_DIR/headers" 'Strict-Transport-Security: max-age=15552000' 'maintenance preserves HSTS'
  assert_contains "$STATE_DIR/body" '"retryable":true' 'retryable body'
done
for path in /health /ready; do
  assert_equals "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: production.test' "http://127.0.0.1:$port$path")" 200 'probe remains available'
done
assert_equals "$(curl -s -H 'Host: sandbox.test' "http://127.0.0.1:$port/v1/auth/session")" 'other tier' 'other tier remains serving'
rm "$STATE_DIR/rate-maintenance-production"
render_rate_maintenance production "$STATE_DIR/production.conf"
{ printf 'events {}\nhttp {\n'; cat "$STATE_DIR/production.conf" "$STATE_DIR/sandbox.conf"; printf '}\n'; } >"$STATE_DIR/nginx.conf"
docker exec "$nginx_id" nginx -s reload
for attempt in {1..50}; do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: production.test' "http://127.0.0.1:$port/v1/auth/session")"
  [[ "$code" != 200 ]] || break
  sleep 0.1
done
assert_equals "$code" 200 'verified reopening removes maintenance'
printf 'PASS (including real nginx HTTP proof)\n'
