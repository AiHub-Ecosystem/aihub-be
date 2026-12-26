#!/usr/bin/env bash
# Pins ADR-0277 on the Production hostname: a Sandbox key is served by Sandbox
# (#2508), and whatever gates the Sandbox hostname also gates that key there,
# and nothing else (#2507). The static half drives apply_slots and route_change
# with a stand-in nginx helper; the runtime half loads both rendered policies
# into a real nginx.
set -Eeuo pipefail
cd "$(dirname "$0")/../../../.."
source test/ops/blue-green/blue-green-spec-helpers.sh
source scripts/ops/blue-green/rate-counter-cutover.sh
mkdir -p temp
test_root="$(mktemp -d "$PWD/temp/sandbox-key-gate.XXXXXX")"
native_path() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s\n' "$1"; fi; }
native_root="$(native_path "$test_root")"
cleanup() {
  if [[ -f "$test_root/nginx.pid" ]]; then
    nginx -s stop -p "$native_root/" -c "$native_root/nginx.conf" >/dev/null 2>&1 || true
  fi
  # real-timer-ok: a real nginx releases its files shortly after it stops.
  for _ in {1..30}; do rm -rf -- "$test_root" 2>/dev/null && break; sleep 0.1; done
  rmdir temp 2>/dev/null || true
}
trap cleanup EXIT

STATE_DIR="$test_root/state"
API_CONFIG="$test_root/api.conf"
SANDBOX_CONFIG="$test_root/sandbox.conf"
export AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics"
PENDING_FILE="$STATE_DIR/pending.tsv"
NGINX_STAGING="$test_root/staging"
NGINX_HELPER=apply-helper
mkdir -p "$STATE_DIR" "$NGINX_STAGING"
for name in active_slot slot_for_port slot_for_socket port_for_slot config_source \
  render_config retarget_config slot_scrape_target render_slot_scrape_targets apply_slots block_practice_sessions render_practice_policy \
  practice_block_answered verify_practice_block load_sandbox_route_state; do
  definition="$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
  [[ -n "$definition" ]] || fail "$name is missing from blue-green-host.sh"
  eval "$definition"
done
PRACTICE_BLOCK_MARKER='# aihub-managed: writing-practice-session-block (#2208)'
production_slot_a_port=3021 sandbox_slot_a_port=3022
production_host=api.test sandbox_host=sandbox.test sandbox_routed=true
nginx_override_production= nginx_override_sandbox=
socket_dir=
slot_target() { printf '127.0.0.1:%s\n' "$(port_for_slot "$1" "$2")"; }
image_honors_practice=true
practice_sessions_honored() { [[ "$image_honors_practice" == true ]]; }
probe_host() { :; }
sudo() {
  [[ "$2" == "$NGINX_HELPER" ]] || fail "unexpected sudo: $*"
  cp "$NGINX_STAGING/aihub-api.conf" "$API_CONFIG"
  if [[ -f "$NGINX_STAGING/sandbox.conf" ]]; then cp "$NGINX_STAGING/sandbox.conf" "$SANDBOX_CONFIG"; else rm -f "$SANDBOX_CONFIG"; fi
  printf 'AIHUB_HOST_CONFIG_VERSION=4\n'
}
# The public edge: answers from the live policy of the host that was asked, and
# gates the Production host only for a Sandbox-key request.
shared_edge_effective=true
curl() {
  printf '%s\n' "$*" >>"$test_root/probes"
  local gate= marker=
  if [[ "$*" == *"https://$sandbox_host/"* ]]; then
    if route_config_withdrawn "$SANDBOX_CONFIG"; then gate=withdrawn
    elif grep -Fq '# aihub-rate-maintenance-begin' "$SANDBOX_CONFIG"; then gate=maintenance
    elif grep -Fq "$PRACTICE_BLOCK_MARKER" "$SANDBOX_CONFIG"; then gate=practice; fi
  elif [[ "$*" == *'X-API-Key: aihub_sandbox_'* && "$shared_edge_effective" == true ]]; then
    gate="$(sandbox_key_gate "$API_CONFIG")"
  fi
  case "$gate" in
    withdrawn) marker='X-AIHUB-Route-Withdrawn: true' ;;
    maintenance) marker='X-AIHUB-Rate-Maintenance: true' ;;
    practice) marker='X-AIHUB-Edge-Block: writing-practice-session' ;;
    *) printf 'HTTP/2 401\r\n\r\n'; return 0 ;;
  esac
  printf 'HTTP/2 503\r\n%s\r\nRetry-After: 120\r\n\r\n{"error":{"code":"AI_SERVICE_UNAVAILABLE","retryable":true}}' "$marker"
}
sleep() { :; }

assert_gate() {
  assert_equals "$(sandbox_key_gate "$API_CONFIG")" "$1" "$2"
  assert_equals "$(active_slot production "$API_CONFIG")" "$3" "$2: one active Production slot"
}

cp ops/nginx/aihub-api.conf "$API_CONFIG"
cp ops/nginx/sandbox.conf "$SANDBOX_CONFIG"
apply_slots a a
cmp -s "$API_CONFIG" ops/nginx/aihub-api.conf || fail 'an ungated Sandbox leaves the Production policy untouched'

# --- routing ------------------------------------------------------------------
route_line='~^aihub_sandbox_ sandbox;'
cp "$API_CONFIG" "$test_root/api.routed"
cp "$SANDBOX_CONFIG" "$test_root/sandbox.routed"
assert_contains "$API_CONFIG" "$route_line" 'a live Sandbox is routed by key'
sandbox_name="$(sed -nE 's/^[[:space:]]*server_name (sandbox[^;]+);/\1/p' ops/nginx/sandbox.conf | sort -u)"
assert_contains "$API_CONFIG" "sandbox $sandbox_name;" 'Sandbox gets the hostname its own policy serves'
apply_slots a b
cmp -s "$API_CONFIG" ops/nginx/aihub-api.conf || fail 'a Sandbox slot switch leaves the Production policy untouched'
assert_equals "$(active_slot sandbox "$SANDBOX_CONFIG")" b 'the Sandbox slot moved'
apply_slots b b
assert_contains "$API_CONFIG" "$route_line" 'a Production slot switch keeps the routing'
cp "$API_CONFIG" "$test_root/api.switched"
cp "$SANDBOX_CONFIG" "$test_root/sandbox.switched"
apply_slots a a
# A policy retained from before the routing has no map, and gets none.
cp ops/nginx/sandbox.conf "$test_root/unmapped"
render_sandbox_key_route "$test_root/unmapped" ops/nginx/sandbox.conf
cmp -s "$test_root/unmapped" ops/nginx/sandbox.conf || fail 'a policy without the map is left alone'
# The edge as the release before the routing left it: same zones, address-only keys.
cp ops/nginx/aihub-api.conf "$test_root/api.previous"
cp ops/nginx/sandbox.conf "$test_root/sandbox.previous"
render_sandbox_key_route "$test_root/api.previous"
sed -i -e 's/\$aihub_api_tier\$binary_remote_addr/$binary_remote_addr/' -e 's/_by_tier//' "$test_root/api.previous"

# --- withdrawal ---------------------------------------------------------------
route_change withdraw sandbox
cp "$API_CONFIG" "$test_root/api.withdrawn"
cp "$SANDBOX_CONFIG" "$test_root/sandbox.withdrawn"
assert_gate withdrawn 'withdrawal gates Sandbox keys on the Production host' a
assert_equals "$(grep -c '# aihub-sandbox-key-gate-begin' "$API_CONFIG")" 1 'only the public HTTPS server is gated'
! route_config_withdrawn "$API_CONFIG" || fail 'a Sandbox gate reads as a Production withdrawal'
assert_contains "$AIHUB_HOST_JOB_METRICS_DIR/route-withdrawal.prom" 'aihub_route_withdrawn{tier="production"} 0' 'Production gauge stays clear'
assert_contains "$test_root/probes" "https://$production_host/health" 'withdrawal is proven on the Production host'
assert_contains "$test_root/probes" "https://$sandbox_host/health" 'withdrawal is proven on the Sandbox host'
apply_slots b a
assert_gate withdrawn 'a Production slot switch keeps the gate' b
apply_slots a a

# --- the watchdog sees a gate missing from, or left on, the Production host ----
if route_state_mismatch "$STATE_DIR" sandbox "$SANDBOX_CONFIG" "$API_CONFIG"; then fail 'consistent withdrawal reported as drift'; fi
route_state_mismatch "$STATE_DIR" sandbox "$SANDBOX_CONFIG" ops/nginx/aihub-api.conf || fail 'missing Production-host gate not reported'
if route_state_mismatch "$STATE_DIR" production "$API_CONFIG" "$API_CONFIG"; then fail 'Sandbox gate reported as Production drift'; fi

# --- maintenance takes precedence, then withdrawal returns -------------------
touch "$STATE_DIR/rate-maintenance-sandbox"
apply_slots a a
cp "$API_CONFIG" "$test_root/api.maintenance"
cp "$SANDBOX_CONFIG" "$test_root/sandbox.maintenance"
assert_gate maintenance 'maintenance gates Sandbox keys on the Production host' a
assert_lacks "$API_CONFIG" X-AIHUB-Route-Withdrawn 'one gate at a time'
if route_state_mismatch "$STATE_DIR" sandbox "$SANDBOX_CONFIG" "$API_CONFIG"; then fail 'maintenance reported as withdrawal drift'; fi
verify_rate_maintenance sandbox || fail 'maintenance proven on both hosts'
shared_edge_effective=false
assert_fails verify_rate_maintenance sandbox
verify_rate_maintenance production && fail 'Sandbox maintenance is not Production maintenance'
shared_edge_effective=true
rm "$STATE_DIR/rate-maintenance-sandbox"
apply_slots a a
assert_gate withdrawn 'withdrawal returns after maintenance' a

# --- restoration removes the gate from both policies ---------------------------
route_change restore sandbox
cmp -s "$API_CONFIG" ops/nginx/aihub-api.conf || fail 'restoration leaves the Production policy as it was'
assert_lacks "$SANDBOX_CONFIG" aihub-route-withdrawn 'restoration clears the Sandbox policy'
route_state_mismatch "$STATE_DIR" sandbox "$SANDBOX_CONFIG" "$test_root/api.withdrawn" || fail 'leftover Production-host gate not reported'

# --- an unproven gate undoes the withdrawal -------------------------------------
shared_edge_effective=false
assert_fails route_change withdraw sandbox
cmp -s "$API_CONFIG" ops/nginx/aihub-api.conf || fail 'a failed withdrawal restores the Production policy'
[[ ! -e "$STATE_DIR/route-withdrawn-sandbox" ]] || fail 'a failed withdrawal keeps its flag'

# --- the practice-session block ---------------------------------------------------
image_honors_practice=false
assert_fails apply_slots a a
shared_edge_effective=true
cp ops/nginx/aihub-api.conf "$API_CONFIG"
: >"$test_root/probes"
apply_slots a a || fail 'practice block proven on both hosts'
cp "$API_CONFIG" "$test_root/api.practice"
cp "$SANDBOX_CONFIG" "$test_root/sandbox.practice"
assert_gate practice 'the practice block gates Sandbox keys on the Production host' a
assert_contains "$test_root/probes" "https://$production_host/v2/ielts/writing/practice-sessions/" 'the first gated apply is proven on the Production host'
: >"$test_root/probes"
apply_slots b a
assert_gate practice 'a Production deploy keeps the practice gate' b
assert_equals "$(cat "$test_root/probes")" '' 'a proven gate is not probed again'
image_honors_practice=true

# --- Production gates render beside a Sandbox gate ----------------------------------
printf 'b\n' >"$STATE_DIR/route-withdrawn-production"
printf 'a\n' >"$STATE_DIR/route-withdrawn-sandbox"
apply_slots b a
cp "$API_CONFIG" "$test_root/api.both"
cp "$SANDBOX_CONFIG" "$test_root/sandbox.both"
route_config_withdrawn "$API_CONFIG" || fail 'Production withdrawal still renders'
assert_gate withdrawn 'both gates render' b
rm "$STATE_DIR"/route-withdrawn-*

# --- a retained policy that carries a stale gate, and a removed Sandbox ---------------
nginx_override_production="$test_root/api.withdrawn"
nginx_override_sandbox=template
apply_slots a a
cmp -s "$API_CONFIG" ops/nginx/aihub-api.conf || fail 'a stale gate survives a rollback'
nginx_override_production="$test_root/api.withdrawn"
apply_slots a a false
assert_gate '' 'a disabled Sandbox leaves no gate behind' a
assert_lacks "$API_CONFIG" "$route_line" 'a disabled Sandbox is not routed to'
[[ ! -e "$SANDBOX_CONFIG" ]] || fail 'a disabled Sandbox keeps its policy'
cp "$API_CONFIG" "$test_root/api.disabled"
: >"$test_root/sandbox.disabled"
cp ops/nginx/sandbox.conf "$SANDBOX_CONFIG"
apply_slots a a true
cmp -s "$API_CONFIG" ops/nginx/aihub-api.conf || fail 'an enabled Sandbox is routed to again'
unset -f curl sleep sudo
printf 'Sandbox key gate: static checks passed\n'

# --- runtime half -------------------------------------------------------------------------
if ! command -v nginx >/dev/null 2>&1; then
  [[ "${SANDBOX_KEY_GATE_REQUIRE_RUNTIME:-0}" != 1 ]] || fail 'nginx is required for the strict runtime check'
  printf 'Sandbox key gate: runtime checks skipped (nginx not installed)\n'
  exit 0
fi
edge=18490
# Both real policies on loopback HTTP, each proxying to a stub that names its tier.
write_runtime_config() {
  {
    printf 'pid nginx.pid;\nerror_log error.log;\nevents { worker_connections 64; }\nhttp {\nserver_names_hash_bucket_size 64;\n'
    cat ops/nginx/00-aihub-log-format.conf
    cat "$test_root/api.$1" "$test_root/sandbox.$1" | sed -E \
      -e "s#listen 443 ssl;#listen 127.0.0.1:$edge;#" -e 's#listen 80;#listen 127.0.0.1:18491;#' \
      -e 's#127\.0\.0\.1:19103#127.0.0.1:18492#; s#127\.0\.0\.1:19104#127.0.0.1:18493#' \
      -e 's#127\.0\.0\.1:302([1-4]);#127.0.0.1:1850\1;#' \
      -e '/ssl_|letsencrypt/d' -e 's#access_log /[^ ]+#access_log access.log#'
    local stub='server { listen 127.0.0.1:%s; access_log off; client_max_body_size 0; add_header X-Stub-Saw "$http_host $http_x_forwarded_host $request_uri"; location / { return 200 "%s"; } }\n'
    # shellcheck disable=SC2059
    printf "$stub" 18501 production 18502 sandbox 18503 production-b 18504 sandbox-b
    printf '}\n'
  } >"$test_root/nginx.conf"
}
start_edge() {
  write_runtime_config "$1"
  mkdir -p "$test_root/logs" "$test_root/temp"
  nginx -t -p "$native_root/" -c "$native_root/nginx.conf" >"$test_root/nginx-t.log" 2>&1 ||
    { cat "$test_root/nginx-t.log" >&2; fail "the $1 policies do not load"; }
  nginx -p "$native_root/" -c "$native_root/nginx.conf" >/dev/null 2>&1 &
  for _ in {1..50}; do
    curl -s -o /dev/null --max-time 1 "http://127.0.0.1:18501/" && return 0
    # real-timer-ok: wait for the real nginx to accept connections.
    sleep 0.1
  done
  fail "nginx did not start for the $1 policies"
}
# Reloads a running edge into another pair of policies and waits for it to
# answer WANT to a Sandbox key. Old and new workers overlap after that, so stop
# this edge and start a fresh one before asserting anything else.
reload_edge() {
  write_runtime_config "$1"
  nginx -s reload -p "$native_root/" -c "$native_root/nginx.conf" >/dev/null 2>&1 || fail "reload to the $1 policies"
  for _ in {1..50}; do
    [[ "$(ask "$api" "$grade" "${sandbox_key[@]}")" == "$2" ]] && return 0
    # real-timer-ok: wait for nginx reload to retire the old serving workers.
    sleep 0.1
  done
  tail -3 "$test_root/error.log" >&2
  fail "the edge did not reload into the $1 policies"
}
stop_edge() {
  nginx -s stop -p "$native_root/" -c "$native_root/nginx.conf" >/dev/null 2>&1 || true
  # real-timer-ok: wait for the real nginx to release its port.
  for _ in {1..50}; do curl -s -o /dev/null --max-time 1 "http://127.0.0.1:18501/" || return 0; sleep 0.1; done
  fail 'nginx did not stop'
}
# Prints "<status> <gate marker or upstream body>" for one request.
ask() {
  local host="$1" path="$2" code marker
  shift 2
  code="$(curl -s --max-time 5 -D "$test_root/headers" -o "$test_root/body" -w '%{http_code}' -H "Host: $host" "$@" "http://127.0.0.1:$edge$path")"
  marker="$(tr -d '\r' <"$test_root/headers" | sed -nE 's/^X-AIHUB-(Route-Withdrawn|Rate-Maintenance|Edge-Block): .*/\1/p')"
  printf '%s %s\n' "$code" "${marker:-$(cat "$test_root/body")}"
}
api=api.aihubproduction.com sandbox=sandbox.aihubproduction.com
sandbox_key=(-H 'X-API-Key: aihub_sandbox_secretvalue')
prod_key=(-H 'X-API-Key: aihub_prod_secretvalue')
grade=/v2/ielts/writing/task2/grade
practice=/v2/ielts/writing/practice-sessions/00000000-0000-4000-8000-000000000000/micro-exercises
assert_others_unaffected() {
  local key
  assert_equals "$(ask "$api" "$grade")" '200 production' "$1: no key"
  for key in aihub_prod_secretvalue aihub_sk_secretvalue AIHUB_SANDBOX_x xaihub_sandbox_x; do
    assert_equals "$(ask "$api" "$grade" -H "X-API-Key: $key")" '200 production' "$1: key ${key%_*}"
    assert_equals "$(ask "$api" "$practice" -H "X-API-Key: $key")" '200 production' "$1: practice with ${key%_*}"
  done
}

# From the previous release's running edge into the routing one: a zone that
# kept its name while its key changed would pass `nginx -t` and refuse this.
start_edge previous
assert_equals "$(ask "$api" "$grade" "${sandbox_key[@]}")" '200 production' 'not routed before the release'
reload_edge routed '200 sandbox'
stop_edge

start_edge routed
mapfile -t routes < <(sed -nE 's#^    location (=|\^~)? ?(/v[^ ]+) \{#\2#p' ops/nginx/aihub-api.conf)
((${#routes[@]} >= 12)) || fail 'the public locations were not read'
for path in "${routes[@]}" /v1/sandbox/assertions /health; do
  assert_equals "$(ask "$api" "$path" "${sandbox_key[@]}")" '200 sandbox' "routed $path"
  assert_equals "$(ask "$api" "$path" "${prod_key[@]}")" '200 production' "Production $path"
done
assert_others_unaffected routed
for path in /metrics /ready; do
  assert_equals "$(ask "$api" "$path" "${sandbox_key[@]}" | head -1 | cut -c1-3)" 404 "$path stays private for a Sandbox key"
  assert_equals "$(ask "$api" "$path" | head -1 | cut -c1-3)" 404 "$path stays private"
done
# Neither the tier nor the forwarded host is the client's to choose.
forged=(-H 'X-Forwarded-Host: evil.test' -H 'X-Forwarded-Server: evil.test' -H 'Forwarded: host=evil.test')
assert_equals "$(ask "$api" '/v2/a%2Fb?x=1%202' "${sandbox_key[@]}" "${forged[@]}")" '200 sandbox' 'forged forwarding headers with a Sandbox key'
assert_contains "$test_root/headers" "X-Stub-Saw: $sandbox $sandbox /v2/a%2Fb?x=1%202" 'Sandbox sees its own host and the URI as sent'
assert_equals "$(ask "$api" "$grade" "${prod_key[@]}" -H "X-Forwarded-Host: $sandbox")" '200 production' 'a forged Sandbox host'
assert_contains "$test_root/headers" "X-Stub-Saw: $api $api $grade" 'Production sees its own host'
ask evil.test "$grade" "${sandbox_key[@]}" >/dev/null
assert_contains "$test_root/headers" "X-Stub-Saw: $sandbox $sandbox " 'an unknown Host is not passed to Sandbox'
assert_equals "$(ask "$api" "$grade" "${sandbox_key[@]}" -H 'Content-Length: 29360128' -d x | head -1 | cut -c1-3)" 413 'body limit holds for Sandbox'
assert_equals "$(ask "$sandbox" "$grade")" '200 sandbox' 'the Sandbox host still serves without a key'
# Spending the Sandbox allowance of an address leaves its Production one.
curl -s --max-time 20 -o /dev/null -w '%{http_code}\n' -H "Host: $api" "${sandbox_key[@]}" "http://127.0.0.1:$edge/v1/auth/session?[1-40]" >"$test_root/flood"
assert_contains "$test_root/flood" 429 'a Sandbox flood is refused'
assert_equals "$(ask "$api" /v1/auth/session)" '200 production' 'Production allowance of the same address'
assert_lacks "$test_root/access.log" secretvalue 'no routed key reaches the access log'
stop_edge

start_edge switched
assert_equals "$(ask "$api" "$grade" "${sandbox_key[@]}")" '200 sandbox-b' 'Sandbox keys follow the Sandbox slot'
assert_equals "$(ask "$api" "$grade" "${prod_key[@]}")" '200 production-b' 'Production keys follow the Production slot'
stop_edge

start_edge disabled
assert_equals "$(ask "$api" "$grade" "${sandbox_key[@]}")" '200 production' 'without Sandbox its keys reach Production'
stop_edge

start_edge withdrawn
for path in "$grade" "$practice" /health /ready /metrics /v1/auth/login; do
  assert_equals "$(ask "$api" "$path" "${sandbox_key[@]}" -X POST -d '{}')" '503 Route-Withdrawn' "withdrawn $path"
done
assert_contains "$test_root/headers" 'Retry-After: 120' 'retry hint'
assert_contains "$test_root/headers" 'Strict-Transport-Security:' 'HSTS kept'
assert_contains "$test_root/body" '"code":"AI_SERVICE_UNAVAILABLE"' 'error envelope'
assert_contains "$test_root/body" '"retry_after_ms":120000' 'envelope wait matches the header'
assert_equals "$(ask "$sandbox" "$grade")" '503 Route-Withdrawn' 'Sandbox host withdrawn'
assert_others_unaffected withdrawn
assert_contains "$test_root/access.log" "$grade" 'a gated request keeps its path in the access log'
assert_lacks "$test_root/access.log" secretvalue 'no key reaches the access log'
stop_edge

start_edge maintenance
assert_equals "$(ask "$api" "$grade" "${sandbox_key[@]}")" '503 Rate-Maintenance' 'maintenance'
assert_equals "$(ask "$api" /health "${sandbox_key[@]}")" '200 sandbox' 'maintenance keeps /health'
assert_equals "$(ask "$api" /healthz "${sandbox_key[@]}")" '503 Rate-Maintenance' 'only the exact health path is exempt'
assert_equals "$(ask "$sandbox" "$grade")" '503 Rate-Maintenance' 'Sandbox host in maintenance'
assert_others_unaffected maintenance
stop_edge

start_edge practice
assert_equals "$(ask "$api" "$practice" "${sandbox_key[@]}" -X POST -d '{}')" '503 Edge-Block' 'practice route'
assert_contains "$test_root/headers" 'Retry-After: 300' 'practice retry hint'
assert_equals "$(ask "$api" "/v2/ielts/writing/x/../practice-sessions/a" "${sandbox_key[@]}" --path-as-is)" '503 Edge-Block' 'normalized path'
assert_equals "$(ask "$api" "$grade" "${sandbox_key[@]}")" '200 sandbox' 'other routes stay open'
assert_equals "$(ask "$sandbox" "$practice")" '503 Edge-Block' 'Sandbox host practice route'
assert_others_unaffected practice
stop_edge

start_edge both
assert_equals "$(ask "$api" "$grade")" '503 Route-Withdrawn' 'Production withdrawal stops keyless traffic'
assert_equals "$(ask "$api" "$grade" "${sandbox_key[@]}")" '503 Route-Withdrawn' 'and Sandbox keys'
stop_edge
printf 'Sandbox key gate: runtime checks passed\n'
