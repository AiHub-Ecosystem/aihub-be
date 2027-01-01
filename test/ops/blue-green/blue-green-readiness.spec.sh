#!/usr/bin/env bash
# Keeps deployment readiness compatible with existing images during script-path moves.
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repository_root"
test_root="$(mktemp -d)"
trap 'rm -rf -- "$test_root"' EXIT

source test/ops/blue-green/blue-green-spec-helpers.sh

extract() {
  awk -v name="$1" '
    $0 == name "() {" { printing = 1 }
    printing { print }
    printing && $0 == "}" { exit }
  ' scripts/ops/blue-green/blue-green-host.sh
}

for function_name in container_probe_path container_expected_tier container_ready probe_container_dependencies; do
  definition="$(extract "$function_name")"
  [[ -n "$definition" ]] || fail "$function_name is missing from blue-green-host.sh"
  eval "$definition"
done

current_probe=/app/scripts/ops/monitoring/probe-runtime-dependencies.cjs
legacy_probe=/app/scripts/ops/probe-runtime-dependencies.cjs
available_probe=current
container_service=app
observed_paths="$test_root/observed-paths"
observed_tiers="$test_root/observed-tiers"
observed_runs="$test_root/observed-runs"
release_probe_ok=true
unset AIHUB_IMAGE

sudo() {
  if [[ "$1" == -n && "$2" == docker && "$3" == inspect ]]; then
    printf '%s\n' "$container_service"
    return 0
  fi
  if [[ "$1" == -n && "$2" == docker && "$3" == run ]]; then
    printf '%s\n' "$*" >>"$observed_runs"
    [[ "$release_probe_ok" == true ]]
    return
  fi
  [[ "$1" == -n && "$2" == docker && "$3" == exec ]] || fail "unexpected sudo call: $*"
  if [[ "$4" == -e ]]; then
    printf '%s\n' "$5" >>"$observed_tiers"
    shift 2
  fi
  if [[ "$5" == test && "$6" == -f ]]; then
    case "$7:$available_probe" in
      "$current_probe:current" | "$legacy_probe:legacy") return 0 ;;
      *) return 1 ;;
    esac
  fi
  [[ "$5" == node ]] || fail "unexpected docker command: $*"
  printf '%s\n' "${@: -1}" >>"$observed_paths"
}

assert_equals "$(container_probe_path app-container)" "$current_probe" "current image probe"
assert_equals "$(container_probe_path app-container false)" "$current_probe" "strict current probe"
probe_container_dependencies app-container
container_ready app-container healthy
[[ "$(cat "$observed_paths")" == "$current_probe
$current_probe" ]] || fail "current image checks did not use its probe"

: >"$observed_paths"
available_probe=legacy
assert_equals "$(container_probe_path app-container true)" "$legacy_probe" "legacy image probe"
assert_fails container_probe_path app-container false
probe_container_dependencies app-container true
container_ready app-container healthy
[[ "$(cat "$observed_paths")" == "$legacy_probe
$legacy_probe" ]] || fail "legacy image checks did not use its probe"

# A release-provided image supplies readiness code for slots whose bundled
# probe predates the current readiness schema.
: >"$observed_paths"
: >"$observed_runs"
AIHUB_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  container_ready app-container healthy
assert_contains "$observed_runs" 'container:app-container' "release probe shares the active slot network"
assert_contains "$observed_runs" 'AIHUB_EXPECTED_RUNTIME_TIER=production' "release probe checks the service tier"
assert_contains "$observed_runs" 'ghcr.io/aihub-ecosystem/aihub-be@sha256:' "release probe uses the release image"
assert_contains "$observed_runs" '/app/scripts/ops/monitoring/probe-runtime-dependencies.cjs' "release probe uses its bundled code"
[[ ! -s "$observed_paths" ]] || fail "release probe must not use the active image's bundled script"
release_probe_ok=false
if AIHUB_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  container_ready app-container healthy; then
  fail "release probe failure must keep the active slot gated"
fi
release_probe_ok=true

available_probe=missing
assert_fails container_probe_path app-container true
assert_fails probe_container_dependencies app-container

# The expected Runtime tier follows the Compose service the slot runs as.
available_probe=current
: >"$observed_tiers"
for container_service in app app-slot-b app-sandbox app-sandbox-slot-b; do
  probe_container_dependencies app-container
  container_ready app-container healthy
done
[[ "$(cat "$observed_tiers")" == "AIHUB_EXPECTED_RUNTIME_TIER=production
AIHUB_EXPECTED_RUNTIME_TIER=production
AIHUB_EXPECTED_RUNTIME_TIER=production
AIHUB_EXPECTED_RUNTIME_TIER=production
AIHUB_EXPECTED_RUNTIME_TIER=sandbox
AIHUB_EXPECTED_RUNTIME_TIER=sandbox
AIHUB_EXPECTED_RUNTIME_TIER=sandbox
AIHUB_EXPECTED_RUNTIME_TIER=sandbox" ]] || fail "readiness and dependency probes did not expect each slot's tier"

container_service=
assert_fails probe_container_dependencies app-container
assert_fails container_ready app-container healthy

# --- configured ingress gate (#2308) ---------------------------------------
# Loopback health/readiness stays successful throughout; only the host-side
# ingress probe (socket or published port, via slot_target) decides.
for function_name in port_for_slot service_for_slot slot_target \
  tier_slot_for_service probe_service_ingress wait_service_ready; do
  definition="$(extract "$function_name")"
  [[ -n "$definition" ]] || fail "$function_name is missing from blue-green-host.sh"
  eval "$definition"
done

production_slot_a_port=3021
sandbox_slot_a_port=3022
socket_dir=/srv/aihub/socket
slot_is_socket=true
slot_listens_on_socket() { [[ "$slot_is_socket" == true ]]; }
ingress_up=false
ingress_ok_after=0
ingress_calls=0
curl_calls="$test_root/curl-calls"
: >"$curl_calls"
curl() {
  ingress_calls=$((ingress_calls + 1))
  printf '%s\n' "$*" >>"$curl_calls"
  [[ "$ingress_up" == true && "$ingress_calls" -gt "$ingress_ok_after" ]]
}
container_id() { printf 'candidate-container\n'; }
container_ready() { return 0; }
container_revision() { printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'; }
candidate_state_safe() { return 0; }
app_containers_safe() { return 0; }
sleep() { :; }

reset_ingress() {
  ingress_calls=0
  ingress_ok_after=0
  : >"$curl_calls"
}
ready() { wait_service_ready "$1" "${2:-5}" "" "" false false; }

# Socket absent or refusing: loopback is healthy, curl cannot connect, and
# the candidate never becomes ready, so no route switch can follow.
reset_ingress
socket_dir=/srv/aihub/socket
slot_is_socket=true
ingress_up=false
assert_fails ready app-slot-b 2
assert_contains "$curl_calls" '--unix-socket /srv/aihub/socket/app-slot-b.sock' "socket candidate probed over its socket"
assert_contains "$curl_calls" 'http://localhost/health' "socket probe asks the app itself"

# A socket that opens late is polled within the same budget, not rejected.
reset_ingress
ingress_up=true
ingress_ok_after=2
ready app-slot-b 5 || fail "late socket must be polled until it accepts"
[[ "$ingress_calls" -eq 3 ]] || fail "expected 3 ingress polls, got $ingress_calls"

# Rollback target predating socket mode: reached by its published port.
reset_ingress
slot_is_socket=false
ready app 5 || fail "port-backed rollback target must stay ready"
assert_contains "$curl_calls" 'http://127.0.0.1:3021/health' "old container probed on its published port"
assert_lacks "$curl_calls" '--unix-socket' "old container must not be probed over a socket"

# Socket off entirely: published port, and a dead port still gates readiness.
reset_ingress
socket_dir=
slot_is_socket=true
ready app-slot-b 5 || fail "port-mode candidate must stay ready"
assert_contains "$curl_calls" 'http://127.0.0.1:3023/health' "port-mode candidate probed on slot B port"
assert_lacks "$curl_calls" '--unix-socket' "port-mode candidate must not use a socket"
reset_ingress
ingress_up=false
assert_fails ready app-slot-b 2

assert_fails probe_service_ingress app-unknown

printf 'blue-green readiness spec: current and legacy probe paths and ingress gate pass\n'
