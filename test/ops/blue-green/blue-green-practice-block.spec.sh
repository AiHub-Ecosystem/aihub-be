#!/usr/bin/env bash
# Pins ADR-0215 at the Sandbox edge (#2208): whenever nginx is pointed at a
# Sandbox slot whose image predates stored practice-session assignments, the
# practice-session route is blocked in the same reload and the block is proven
# on the public edge. The static half lifts the functions out of the deploy
# script and runs them against fixtures and stand-ins; the runtime half loads
# the rendered policy into a real nginx and counts upstream requests.
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repository_root"
test_root="$(mktemp -d)"
cleanup() {
  if [[ -f "$test_root/nginx.pid" ]]; then
    nginx -s quit -p "$test_root/" -c "$test_root/nginx.conf" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$test_root"
}
trap cleanup EXIT
require_runtime="${PRACTICE_BLOCK_REQUIRE_RUNTIME:-0}"

# shellcheck source=test/ops/blue-green/blue-green-spec-helpers.sh
source test/ops/blue-green/blue-green-spec-helpers.sh
source scripts/ops/blue-green/rate-counter-cutover.sh
rate_transition_required() { printf 'false\n'; }

for function_name in slot_for_port slot_for_socket active_slot port_for_slot \
  service_for_slot slot_target retarget_config slot_scrape_target render_slot_scrape_targets config_source render_config \
  apply_slots retained_dir live_config_for set_rollback_nginx_override \
  snapshot_live_configs restore_active_after_rollback_failure rollback_current_tier \
  record_rollback_attempt start_rollback_record finish_rollback_record check_tier_vault_agents \
  practice_sessions_honored block_practice_sessions render_practice_policy \
  practice_block_answered verify_practice_block; do
  definition="$(extract "$function_name" scripts/ops/blue-green/blue-green-host.sh)"
  [[ -n "$definition" ]] || fail "$function_name is missing from blue-green-host.sh"
  eval "$definition"
done

PRACTICE_BLOCK_MARKER='# aihub-managed: writing-practice-session-block (#2208)'
marker="$PRACTICE_BLOCK_MARKER"
production_slot_a_port=3021
sandbox_slot_a_port=3022
socket_dir=
slot_listens_on_socket() { return 1; }
sandbox_routed=true
nginx_override_production=""
nginx_override_sandbox=""
production_host=api.example.test
sandbox_host=sandbox.example.test

STATE_DIR="$test_root/state"
CONFIG_DIR="$STATE_DIR/config"
mkdir -p "$STATE_DIR"
live_dir="$test_root/nginx"
API_CONFIG="$live_dir/aihub-api.conf"
SANDBOX_CONFIG="$live_dir/sandbox.conf"
NGINX_STAGING="$test_root/staging"
NGINX_HELPER="$test_root/apply-helper.sh"
published="$test_root/published"
mkdir -p "$live_dir" "$NGINX_STAGING" "$published"

# Stands in for the privileged helper: publishes the staged files in one step,
# as one nginx reload does, and keeps a copy of every Sandbox policy it publishes.
cat >"$NGINX_HELPER" <<HELPER
#!/usr/bin/env bash
cp "$NGINX_STAGING/aihub-api.conf" "$API_CONFIG"
if [[ -f "$NGINX_STAGING/sandbox.conf" ]]; then
  cp "$NGINX_STAGING/sandbox.conf" "$SANDBOX_CONFIG"
  cp "$NGINX_STAGING/sandbox.conf" "$published/\$(date +%s%N).conf"
else
  rm -f "$SANDBOX_CONFIG"
fi
printf 'AIHUB_HOST_CONFIG_VERSION=4\n'
HELPER
chmod +x "$NGINX_HELPER"
sudo() { shift; "$@"; }

# Sandbox containers whose image ships the assignment migration.
compatible_services=""
missing_services=""
container_id() {
  [[ " $missing_services " == *" $1 "* ]] || printf 'id-%s\n' "$1"
}
docker() {
  local source="${2:-}"
  [[ "$1" == cp && "${source#*:}" == /app/prisma/migrations/0083_writing_practice_session_routing/migration.sql ]] ||
    return 1
  source="${source%%:*}"
  [[ " $compatible_services " == *" ${source#id-} "* ]]
}

# The public edge answers the probe with the block only when nginx serves it.
edge_effective=true
probes="$test_root/probes"
: >"$probes"
curl() {
  printf '%s\n' "$*" >>"$probes"
  if [[ "$edge_effective" == true ]] && grep -Fq "$marker" "$SANDBOX_CONFIG"; then
    printf 'HTTP/2 503\r\nx-aihub-edge-block: writing-practice-session\r\nretry-after: 300\r\n\r\n'
  else
    printf 'HTTP/2 401\r\ncontent-type: application/json\r\n\r\n'
  fi
}

# Everything a rollback does around the edge switch succeeds.
compose=(true)
check_vault_agent() { return 0; }
container_running() { return 0; }
wait_service_ready() { return 0; }
probe_window() { return 0; }
probe_host() { return 0; }
probe_container_dependencies() { return 0; }
app_containers_safe() { return 0; }
record_release() { return 0; }
clear_pending() { return 0; }
container_revision() { printf '%s\n' "$sha_old"; }

sha_old="$(printf 'a%.0s' {1..40})"

# The practice-session location of a rendered Sandbox policy.
practice_location() {
  awk '
    /location \^~ \/v2\/ielts\/writing\/practice-sessions\/ \{/ { printing = 1 }
    printing { print }
    printing && /^[[:space:]]*}[[:space:]]*$/ { exit }
  ' "$1"
}

assert_blocked() {
  practice_location "$1" >"$test_root/location"
  assert_contains "$test_root/location" "$marker" "$2: practice-session route blocked"
  assert_lacks "$test_root/location" proxy_pass "$2: a blocked route never proxies"
  assert_contains "$test_root/location" 'add_header Strict-Transport-Security "max-age=15552000" always;' \
    "$2: the block keeps the server's HSTS header"
  assert_equals "$(grep -cF "$marker" "$1")" 1 "$2: exactly one managed block"
}

assert_open() {
  practice_location "$1" >"$test_root/location"
  assert_lacks "$test_root/location" "$marker" "$2: practice-session route open"
  grep -Eq 'proxy_pass http://(aihub_sandbox_app|\$aihub_api_upstream);' "$test_root/location" ||
    fail "$2: route proxies to its slot"
  grep -Fq "server 127.0.0.1:$3;" "$1" || fail "$2: upstream server line carries its slot port"
}

# Production on slot A, Sandbox's assignment-aware candidate on slot B, and the
# pre-assignment release it replaced kept its policy for a rollback.
seed_cutover() {
  rm -rf "$CONFIG_DIR" "$published"/*
  render_config production a "$API_CONFIG"
  render_config sandbox a "$test_root/pre-assignment.conf"
  mkdir -p "$CONFIG_DIR/sandbox/$sha_old"
  cp "$test_root/pre-assignment.conf" "$CONFIG_DIR/sandbox/$sha_old/nginx.conf"
  render_config sandbox b "$SANDBOX_CONFIG"
  edge_effective=true
}

# --- a failed cutover or drain returns to a pre-assignment image: blocked ----
seed_cutover
compatible_services="app-sandbox-slot-b"
cp "$API_CONFIG" "$test_root/production.before"
rollback_current_tier sandbox a b "$sha_old" >/dev/null 2>"$test_root/stderr" ||
  { cat "$test_root/stderr" >&2; fail "rollback to a pre-assignment image with a verified block"; }
assert_equals "$(active_slot sandbox "$SANDBOX_CONFIG")" a "sandbox returned to slot A"
assert_blocked "$SANDBOX_CONFIG" "automatic rollback"
assert_contains "$SANDBOX_CONFIG" 'location = /v2/ielts/writing/micro-exercises {' "other Sandbox routes stay"
assert_equals "$(grep -c 'proxy_pass http://aihub_sandbox_app' "$SANDBOX_CONFIG")" \
  "$(($(grep -c 'proxy_pass http://aihub_sandbox_app' "$test_root/pre-assignment.conf") - 1))" \
  "only the practice-session upstream is removed"
assert_equals "$(sandbox_key_gate "$API_CONFIG")" practice "Sandbox keys on the Production host are blocked too"
cp "$API_CONFIG" "$test_root/production.after"
render_sandbox_key_gates "$test_root/production.after"
cmp -s "$test_root/production.after" "$test_root/production.before" || fail "Production otherwise keeps its live policy"
assert_open "$API_CONFIG" "Production practice-session route" 3021
grep -q 'practice-sessions/[0-9a-f-]*/micro-exercises' "$probes" || fail "the block is proven on the public edge"
for config in "$published"/*.conf; do
  if [[ "$(active_slot sandbox "$config")" == a ]]; then
    assert_blocked "$config" "every policy that reaches slot A"
  fi
done

# --- a later apply keeps the block while the old image still serves ----------
# A Production deploy leaves the proven Sandbox policy as it is, so a flaky probe
# cannot fail it after nginx has switched.
edge_effective=false
: >"$probes"
nginx_override_production=template
apply_slots b a true 2>"$test_root/stderr" || { cat "$test_root/stderr" >&2; fail "production deploy beside a blocked Sandbox"; }
assert_blocked "$SANDBOX_CONFIG" "a preexisting block survives an unrelated apply"
assert_equals "$(wc -l <"$probes" | tr -d ' ')" 0 "an unchanged Sandbox policy is not probed again"
edge_effective=true

# --- an assignment-aware release serving again restores the route -----------
compatible_services="app-sandbox-slot-b"
nginx_override_sandbox=template
apply_slots a b true 2>"$test_root/stderr" || { cat "$test_root/stderr" >&2; fail "deploy an assignment-aware release"; }
assert_open "$SANDBOX_CONFIG" "assignment-aware deploy" 3024

# --- a compatible rollback leaves the route open -----------------------------
seed_cutover
compatible_services="app-sandbox app-sandbox-slot-b"
: >"$probes"
rollback_current_tier sandbox a b "$sha_old" >/dev/null 2>&1 || fail "compatible rollback"
assert_open "$SANDBOX_CONFIG" "compatible rollback" 3022
assert_equals "$(wc -l <"$probes" | tr -d ' ')" 0 "an open route is not probed"

# --- an image that cannot be inspected counts as pre-assignment --------------
seed_cutover
compatible_services="app-sandbox-slot-b"
missing_services="app-sandbox"
nginx_override_sandbox="$CONFIG_DIR/sandbox/$sha_old/nginx.conf"
apply_slots a a true 2>/dev/null || fail "unverified image served with the block"
assert_blocked "$SANDBOX_CONFIG" "unverified image"
missing_services=""

# --- a block that does not take effect fails with a diagnostic --------------
seed_cutover
compatible_services="app-sandbox-slot-b"
edge_effective=false
if rollback_current_tier sandbox a b "$sha_old" >/dev/null 2>"$test_root/stderr"; then
  fail "an unproven block must fail the automatic rollback"
fi
assert_contains "$test_root/stderr" 'practice-session block not verified on sandbox' "actionable rollback diagnostic"
assert_contains "$test_root/stderr" 'docs/operations/sandbox-provisioning.md' "diagnostic names the runbook"

# --- a manual rollback whose block fails returns to the active release -------
seed_cutover
compatible_services="app-sandbox-slot-b"
snapshot_live_configs
edge_effective=false
nginx_override_sandbox="$CONFIG_DIR/sandbox/$sha_old/nginx.conf"
assert_fails apply_slots a a true
edge_effective=true
restore_active_after_rollback_failure app-sandbox-slot-b id-app-sandbox-slot-b a b >/dev/null 2>&1 ||
  fail "manual rollback restores the active release"
assert_equals "$(active_slot sandbox "$SANDBOX_CONFIG")" b "the assignment-aware release serves again"
assert_open "$SANDBOX_CONFIG" "restored release" 3024

# --- a compatible target whose kept policy is blocked stays blocked ----------
seed_cutover
compatible_services="app-sandbox-slot-b"
nginx_override_sandbox="$CONFIG_DIR/sandbox/$sha_old/nginx.conf"
apply_slots a a true 2>/dev/null
cp "$SANDBOX_CONFIG" "$test_root/blocked-b.conf"
compatible_services="app-sandbox app-sandbox-slot-b"
nginx_override_sandbox="$test_root/blocked-b.conf"
apply_slots a a true 2>"$test_root/stderr" || fail "compatible target with a kept block"
assert_blocked "$SANDBOX_CONFIG" "a kept block is not guessed away"
assert_contains "$test_root/stderr" 'keeps the practice-session block' "the kept block is reported"

# --- an unrecognised practice-session location is refused --------------------
seed_cutover
compatible_services="app-sandbox-slot-b"
sed -E '/location \^~ \/v2\/ielts\/writing\/practice-sessions\/ \{/,/^[[:space:]]*}/s#proxy_pass[^;]*;#deny all;#' \
  "$test_root/pre-assignment.conf" >"$test_root/edited.conf"
printf '      location = /keep-an-upstream { proxy_pass http://127.0.0.1:3022; }\n' >>"$test_root/edited.conf"
cp "$SANDBOX_CONFIG" "$test_root/before.conf"
nginx_override_sandbox="$test_root/edited.conf"
if apply_slots a a true 2>"$test_root/stderr"; then
  fail "an unrecognised practice-session location must be refused"
fi
assert_contains "$test_root/stderr" 'practice-session location' "refusal names the location"
cmp -s "$SANDBOX_CONFIG" "$test_root/before.conf" || fail "a refused render changes nothing"
grep -v '/v2/ielts/writing/practice-sessions/' "$test_root/pre-assignment.conf" >"$test_root/missing.conf"
nginx_override_sandbox="$test_root/missing.conf"
if apply_slots a a true 2>"$test_root/stderr"; then
  fail "a missing practice-session location must be refused"
fi
assert_contains "$test_root/stderr" 'practice-session location is missing or not recognised' "refusal names the missing location"

# --- an edge switch that fails during a deploy rolls the tier back ----------
# The reload has already happened when apply_slots fails, so deploy_tier must
# take its rollback branch instead of exiting with the candidate live.
(
  eval "$(extract deploy_tier scripts/ops/blue-green/blue-green-host.sh)"
  AIHUB_IMAGE=candidate
  candidate_restart_baseline=0
  active_slot() { printf 'a\n'; }
  other_slot() { printf 'b\n'; }
  retain_live_nginx() { return 0; }
  write_pending() { return 0; }
  start_candidate() { return 0; }
  container_ready() { return 0; }
  candidate_state_safe() { return 0; }
  capture_resources() { return 0; }
  # Everything after the switch succeeds, so only the guard can roll back.
  drain_old_slot() { return 0; }
  refresh_stopped_app_logging() { return 0; }
  retain_release_inputs() { return 0; }
  edge_monitor_failures=""
  apply_slots() { return 1; }
  rolled_back="$test_root/rolled-back"
  rollback_current_tier() { printf '%s\n' "$*" >"$rolled_back"; }
  if deploy_tier production >/dev/null 2>"$test_root/stderr"; then
    fail "a deploy whose edge switch failed must not report success"
  fi
  assert_contains "$rolled_back" "production a b $sha_old" "a failed edge switch rolls the deployed tier back"
  assert_contains "$test_root/stderr" 'previous slot restored' "the deploy reports the rollback"
)

printf 'practice-session block: static checks passed\n'

# --- runtime half: the rendered policy under a real nginx --------------------
if ! command -v nginx >/dev/null 2>&1; then
  [[ "$require_runtime" != 1 ]] || fail "nginx is required for the strict runtime check"
  printf 'practice-session block: runtime checks skipped (nginx not installed)\n'
  exit 0
fi

edge_port=18480
upstream_port=18422
for port in "$edge_port" "$upstream_port"; do
  if command -v curl >/dev/null && command curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$port/"; then
    [[ "$require_runtime" != 1 ]] || fail "127.0.0.1:$port is in use"
    printf 'practice-session block: runtime checks skipped (127.0.0.1:%s is in use)\n' "$port"
    exit 0
  fi
done

# One server of the rendered policy, reachable over plain HTTP on loopback.
runtime_server() {
  awk 'NR > 1 && /^  server \{/ { exit } { print }' "$1" |
    sed -E \
      -e "s#127\\.0\\.0\\.1:3022#127.0.0.1:${upstream_port}#g" \
      -e "s#listen 443 ssl;#listen 127.0.0.1:${edge_port};#" \
      -e '/ssl_|letsencrypt/d' \
      -e "s#access_log [^ ]+#access_log $test_root/edge.log#"
}

start_edge() {
  {
    printf 'pid %s/nginx.pid;\nerror_log %s/error.log;\nevents { worker_connections 64; }\nhttp {\n' "$test_root" "$test_root"
    cat ops/nginx/00-aihub-log-format.conf
    printf 'client_body_temp_path %s/body;\nlog_format upstream_hit "$request_method $request_uri";\n' "$test_root"
    runtime_server "$1"
    printf '  server {\n    listen 127.0.0.1:%s;\n    access_log %s/upstream.log upstream_hit;\n    location / { return 200 "upstream"; }\n  }\n}\n' \
      "$upstream_port" "$test_root"
  } >"$test_root/nginx.conf"
  mkdir -p "$test_root/body"
  nginx -t -p "$test_root/" -c "$test_root/nginx.conf" >/dev/null 2>"$test_root/nginx-t.log" ||
    { cat "$test_root/nginx-t.log" >&2; fail "the rendered Sandbox policy does not load"; }
  nginx -p "$test_root/" -c "$test_root/nginx.conf"
}

stop_edge() {
  nginx -s quit -p "$test_root/" -c "$test_root/nginx.conf" >/dev/null 2>&1 || true
  for _ in {1..50}; do [[ -f "$test_root/nginx.pid" ]] || break; sleep 0.1; done
  rm -f "$test_root/upstream.log"
}

practice_path=/v2/ielts/writing/practice-sessions/00000000-0000-4000-8000-000000000000/micro-exercises

seed_cutover
compatible_services="app-sandbox-slot-b"
nginx_override_sandbox="$CONFIG_DIR/sandbox/$sha_old/nginx.conf"
apply_slots a a true 2>/dev/null || fail "render the blocked policy"
start_edge "$SANDBOX_CONFIG"
command curl -s -D "$test_root/headers" -o "$test_root/body.json" -X POST \
  -H 'Content-Type: application/json' --data '{}' "http://127.0.0.1:${edge_port}${practice_path}" >/dev/null
grep -qE '^HTTP/1\.1 503' "$test_root/headers" || fail "blocked route answers 503"
grep -qi '^x-aihub-edge-block: writing-practice-session' "$test_root/headers" || fail "block header present"
grep -qi '^retry-after: 300' "$test_root/headers" || fail "Retry-After present"
grep -qi '^strict-transport-security:' "$test_root/headers" || fail "HSTS still sent on the blocked route"
grep -q '"code":"AI_SERVICE_UNAVAILABLE"' "$test_root/body.json" || fail "error envelope code"
grep -q '"retryable":true' "$test_root/body.json" || fail "error envelope is retryable"
command curl -s -o /dev/null -X POST --data '{}' "http://127.0.0.1:${edge_port}/v2/ielts/writing/micro-exercises"
assert_lacks "$test_root/upstream.log" practice-sessions "a blocked route sends nothing upstream"
assert_contains "$test_root/upstream.log" 'POST /v2/ielts/writing/micro-exercises' "other Sandbox routes still proxy"
stop_edge

compatible_services="app-sandbox app-sandbox-slot-b"
nginx_override_sandbox=template
apply_slots a a true 2>/dev/null || fail "render the open policy"
start_edge "$SANDBOX_CONFIG"
command curl -s -o /dev/null -X POST --data '{}' "http://127.0.0.1:${edge_port}${practice_path}"
assert_contains "$test_root/upstream.log" "POST $practice_path" "the restored route proxies again"
stop_edge

printf 'practice-session block: runtime checks passed\n'
