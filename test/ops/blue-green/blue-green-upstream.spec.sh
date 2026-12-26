#!/usr/bin/env bash
# Pins how a deployment slot maps to its nginx upstream, which is either the
# slot's published TCP port or, once the apps listen on a Unix socket, its
# socket file. The functions are lifted out of the deploy script and the status
# report and run against fixtures, so no Docker, nginx or sudo is needed.
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repository_root"
test_root="$(mktemp -d)"
trap 'rm -rf -- "$test_root"' EXIT

source test/ops/blue-green/blue-green-spec-helpers.sh

for function_name in slot_for_port slot_for_socket active_slot render_config \
  port_for_slot service_for_slot slot_target retarget_config slot_scrape_target \
  render_slot_scrape_targets; do
  definition="$(extract "$function_name" scripts/ops/blue-green/blue-green-host.sh)"
  [[ -n "$definition" ]] || fail "$function_name is missing from blue-green-host.sh"
  eval "$definition"
done
eval "$(extract active_upstream ops/status.sh)"
eval "$(extract route_config_slot scripts/ops/blue-green/route-withdrawal.sh)"
eval "$(extract probe_slot_health scripts/ops/blue-green/route-withdrawal.sh)"

production_slot_a_port=3021
sandbox_slot_a_port=3022
socket_dir=
slot_is_socket=false
slot_listens_on_socket() { [[ "$slot_is_socket" == true ]]; }
# Services with a container, as `compose ps --all` would list them.
present_services="app app-slot-b app-sandbox app-sandbox-slot-b"
container_id() { [[ " $present_services " == *" $1 "* ]] && printf 'id-%s\n' "$1"; return 0; }

config() {
  printf 'server {\n  location / {\n    proxy_pass %s;\n  }\n}\n' "$1" >"$test_root/nginx.conf"
  printf '%s\n' "$test_root/nginx.conf"
}

upstream_config() {
  printf 'upstream app {\n  server %s;\n  keepalive 32;\n}\nserver {\n  location / {\n    proxy_pass http://app;\n  }\n}\n' "$1" >"$test_root/nginx.conf"
  printf '%s\n' "$test_root/nginx.conf"
}

# --- reading the active slot from a rendered config -------------------------
assert_equals "$(active_slot production "$(config http://127.0.0.1:3021)")" a "production port A"
assert_equals "$(active_slot production "$(config http://127.0.0.1:3023)")" b "production port B"
assert_equals "$(active_slot sandbox "$(config http://127.0.0.1:3022)")" a "sandbox port A"
assert_equals "$(active_slot sandbox "$(config http://127.0.0.1:3024)")" b "sandbox port B"
assert_equals "$(active_slot production "$(config http://unix:/srv/aihub/socket/app.sock)")" a "production socket A"
assert_equals "$(active_slot production "$(config http://unix:/srv/aihub/socket/app-slot-b.sock)")" b "production socket B"
assert_equals "$(active_slot sandbox "$(config http://unix:/srv/aihub/socket/app-sandbox.sock)")" a "sandbox socket A"
assert_equals "$(active_slot sandbox "$(config http://unix:/srv/aihub/socket/app-sandbox-slot-b.sock)")" b "sandbox socket B"
assert_equals "$(active_slot production "$(config http://127.0.0.1:3023/v1/%E0%A4%A)")" b "production port B with a URI"
assert_equals "$(active_slot production "$(config http://unix:/srv/aihub/socket/app-slot-b.sock:/v1/%E0%A4%A)")" b "production socket B with a URI"

# A socket belongs to one tier, and an unknown file name is refused.
assert_fails active_slot production "$(config http://unix:/srv/aihub/socket/app-sandbox.sock)"
assert_fails active_slot sandbox "$(config http://unix:/srv/aihub/socket/app.sock)"
assert_fails active_slot production "$(config http://unix:/srv/aihub/socket/other.sock)"
assert_fails active_slot production "$(config http://127.0.0.1:9999)"

# The named-upstream form (#455) reads the slot from its server line.
assert_equals "$(active_slot production "$(upstream_config 127.0.0.1:3023)")" b "production upstream port B"
assert_equals "$(active_slot sandbox "$(upstream_config unix:/srv/aihub/socket/app-sandbox.sock)")" a "sandbox upstream socket A"
assert_fails active_slot production "$(upstream_config 127.0.0.1:3022)"

# Two different upstreams in one file are never a single active slot.
printf 'proxy_pass http://127.0.0.1:3021;\nproxy_pass http://unix:/srv/aihub/socket/app.sock;\n' \
  >"$test_root/mixed.conf"
assert_fails active_slot production "$test_root/mixed.conf"

# --- the status report reads the same two forms -----------------------------
assert_equals "$(active_upstream "$(config http://127.0.0.1:3021)")" "127.0.0.1:3021" "status port"
assert_equals "$(active_upstream "$(config http://unix:/srv/aihub/socket/app-slot-b.sock)")" \
  "unix:/srv/aihub/socket/app-slot-b.sock" "status socket"
assert_equals "$(active_upstream "$(config http://127.0.0.1:3023/v1/%E0%A4%A)")" "127.0.0.1:3023" "status port with a URI"
assert_equals "$(active_upstream "$(config http://unix:/srv/aihub/socket/app-slot-b.sock:/v1/%E0%A4%A)")" \
  "unix:/srv/aihub/socket/app-slot-b.sock" "status socket with a URI"
assert_equals "$(active_upstream "$(upstream_config 127.0.0.1:3021)")" "127.0.0.1:3021" "status upstream port"
assert_equals "$(active_upstream "$(upstream_config unix:/srv/aihub/socket/app-slot-b.sock)")" \
  "unix:/srv/aihub/socket/app-slot-b.sock" "status upstream socket"

# Only the upstream that proxy_pass references counts (#2445). The unrelated
# block comes first, so a reader that takes the first server line fails too.
referenced_config() {
  local proxy_target="$1" server
  shift
  {
    printf 'upstream other {\n  server 127.0.0.1:9000;\n}\n'
    printf 'map $tier $selected {\n  sandbox app_in_another_file;\n  default app;\n}\n'
    printf 'upstream app {\n'
    for server in "$@"; do printf '  server %s;\n' "$server"; done
    printf '  keepalive 32;\n}\nserver {\n  location / {\n    proxy_pass %s;\n  }\n}\n' "$proxy_target"
  } >"$test_root/nginx.conf"
  printf '%s\n' "$test_root/nginx.conf"
}

assert_equals "$(active_upstream "$(referenced_config http://app 127.0.0.1:3021)")" "127.0.0.1:3021" "referenced upstream port"
assert_equals "$(active_upstream "$(referenced_config http://app unix:/srv/aihub/socket/app-slot-b.sock)")" \
  "unix:/srv/aihub/socket/app-slot-b.sock" "referenced upstream socket"
assert_equals "$(active_upstream "$(referenced_config http://app/v1/%E0%A4%A 127.0.0.1:3021)")" "127.0.0.1:3021" "referenced upstream with a URI"
assert_equals "$(active_upstream "$(referenced_config 'http://$selected' 127.0.0.1:3021)")" "127.0.0.1:3021" "upstream referenced through a map default"
assert_equals "$(active_upstream "$(referenced_config http://127.0.0.1:3023 127.0.0.1:3021)")" "127.0.0.1:3023" "direct port beside unreferenced upstreams"

# Anything short of one known address is refused, never guessed.
assert_fails active_upstream "$(referenced_config http://app 127.0.0.1:3021 127.0.0.1:3023)"
assert_fails active_upstream "$(referenced_config http://app 127.0.0.1:3021 '127.0.0.1:3023 backup')"
assert_fails active_upstream "$(referenced_config http://app 127.0.0.1:3021 10.0.0.1:3021)"
assert_fails active_upstream "$(referenced_config http://app 10.0.0.1:3021)"
assert_fails active_upstream "$(referenced_config http://missing 127.0.0.1:3021)"
assert_fails active_upstream "$(referenced_config 'http://$missing' 127.0.0.1:3021)"
assert_fails active_upstream "$test_root/mixed.conf"

# The deploy readers use the same proxy_pass resolution as status, ignoring an
# unrelated upstream block for port and socket targets.
for target in 127.0.0.1:3023 unix:/srv/aihub/socket/app-slot-b.sock; do
  referenced="$(referenced_config http://app "$target")"
  expected="$(active_upstream "$referenced")"
  assert_equals "$(resolve_nginx_upstream "$referenced" && printf '%s' "$nginx_upstream_address")" \
    "$expected" "deploy resolver matches status for $target"
  assert_equals "$(active_slot production "$referenced")" b "active slot ignores unrelated upstream for $target"
  assert_equals "$(route_config_slot production "$referenced")" b "route slot ignores unrelated upstream for $target"
done
assert_fails active_slot production "$(referenced_config http://missing 127.0.0.1:3021)"
assert_fails route_config_slot production "$(referenced_config http://app 127.0.0.1:3021 127.0.0.1:3023)"
assert_fails resolve_nginx_upstream "$(referenced_config http://app 10.0.0.1:3021)"

curl() {
  printf '%s\n' "${*: -1}" >"$test_root/probed-url"
  printf 204
}
port_config="$(referenced_config http://app 127.0.0.1:3023)"
assert_equals "$(probe_slot_health production "$port_config")" success "health probe uses referenced port"
assert_equals "$(cat "$test_root/probed-url")" http://127.0.0.1:3023/health "health probe ignores unrelated upstream"
timeout() { printf success; }
socket_config="$(referenced_config http://app unix:/srv/aihub/socket/app-slot-b.sock)"
assert_equals "$(probe_slot_health production "$socket_config")" success "health probe uses referenced socket"

# Retargeting changes only the referenced application upstream and proxy_pass
# address. An unrelated block remains byte-identical.
printf 'upstream other {\n    server 127.0.0.1:9000;\n}\n' >>"$port_config"
retarget_config production a "$port_config" "$test_root/retargeted.conf"
assert_equals "$(sed -n '/^upstream other {/,/^}/p' "$test_root/retargeted.conf")" \
  "$(sed -n '/^upstream other {/,/^}/p' "$port_config")" "retarget keeps unrelated block byte-for-byte"
assert_equals "$(active_slot production "$test_root/retargeted.conf")" a "retarget changes referenced upstream"
assert_contains "$test_root/retargeted.conf" 'server 127.0.0.1:3021;' "retarget changes app upstream"

direct_config="$(config 'http://127.0.0.1:3023/v1/status')"
printf 'upstream other {\n    server 127.0.0.1:9000;\n}\n' >>"$direct_config"
retarget_config production a "$direct_config" "$test_root/direct-retargeted.conf"
assert_contains "$test_root/direct-retargeted.conf" 'proxy_pass http://127.0.0.1:3021/v1/status;' \
  "retarget preserves direct proxy URI"
assert_equals "$(sed -n '/^upstream other {/,/^}/p' "$test_root/direct-retargeted.conf")" \
  "$(sed -n '/^upstream other {/,/^}/p' "$direct_config")" "direct retarget keeps unrelated block"

# --- rendering --------------------------------------------------------------
render() {
  render_config "$1" "$2" "$test_root/rendered.conf"
  printf '%s\n' "$test_root/rendered.conf"
}

# The status report resolves every config the deploy can render, and an extra
# upstream block in that file does not change the answer.
assert_status_reads_rendered() {
  local tier="$1" slot="$2" expected="$3" rendered
  rendered="$(render "$tier" "$slot")"
  assert_equals "$(active_upstream "$rendered")" "$expected" "status reads rendered $tier $slot"
  printf 'upstream other {\n    server 127.0.0.1:9000;\n}\n' >>"$rendered"
  assert_equals "$(active_upstream "$rendered")" "$expected" "status reads rendered $tier $slot beside another upstream"
}
socket_dir=
assert_status_reads_rendered production a 127.0.0.1:3021
assert_status_reads_rendered production b 127.0.0.1:3023
assert_status_reads_rendered sandbox a 127.0.0.1:3022
assert_status_reads_rendered sandbox b 127.0.0.1:3024
socket_dir=/srv/aihub/socket
slot_is_socket=true
assert_status_reads_rendered production b unix:/srv/aihub/socket/app-slot-b.sock
assert_status_reads_rendered sandbox a unix:/srv/aihub/socket/app-sandbox.sock

# Socket off: a slot is reached by its port, whatever the container reports.
socket_dir=
slot_is_socket=true
assert_equals "$(active_slot production "$(render production b)")" b "socket off renders port B"
grep -Fq 'server 127.0.0.1:3023;' "$test_root/rendered.conf" || fail "socket off keeps port 3023"
grep -Fq 'proxy_pass http://$aihub_api_upstream/v1/%E0%A4%A;' "$test_root/rendered.conf" || fail "framework-error upstream keeps its URI on port B"

# Socket on, container started with it: nginx gets the socket path.
socket_dir=/srv/aihub/socket
slot_is_socket=true
assert_equals "$(active_slot production "$(render production b)")" b "socket B round-trips"
grep -Fq 'server unix:/srv/aihub/socket/app-slot-b.sock;' "$test_root/rendered.conf" || fail "socket path rendered"
grep -Fq 'proxy_pass http://$aihub_api_upstream/v1/%E0%A4%A;' "$test_root/rendered.conf" || fail "framework-error upstream keeps its URI on a socket"
if grep -Eq '^[[:space:]]*server[[:space:]]+127\.0\.0\.1:' "$test_root/rendered.conf"; then
  fail "no TCP upstream may remain in a socket config"
fi
assert_equals "$(grep -c 'proxy_pass' "$test_root/rendered.conf")" "$(grep -c 'proxy_pass' ops/nginx/aihub-api.conf)" "every location is rewritten"
assert_equals "$(active_slot sandbox "$(render sandbox a)")" a "sandbox socket A round-trips"
grep -Fq 'server unix:/srv/aihub/socket/app-sandbox.sock;' "$test_root/rendered.conf" || fail "sandbox socket path rendered"

# Socket on, but the slot's container predates it: a rollback target keeps its port.
slot_is_socket=false
assert_equals "$(active_slot production "$(render production a)")" a "old container renders port A"
grep -Fq 'server 127.0.0.1:3021;' "$test_root/rendered.conf" || fail "old container keeps port 3021"
grep -Fq 'proxy_pass http://$aihub_api_upstream/v1/%E0%A4%A;' "$test_root/rendered.conf" || fail "framework-error upstream keeps its URI on port A"

# --- per-slot scrape upstreams (#2313) --------------------------------------
# Each scrape upstream names its own slot whichever slot serves traffic, and
# none of the active-upstream readers counts it.
scrape_line() {
  grep -E "# aihub-slot-scrape $2\$" "$1" | sed -E 's/^[[:space:]]*server[[:space:]]+([^[:space:];]+).*/\1/'
}

socket_dir=
slot_is_socket=false
for slot in a b; do
  for tier in production sandbox; do
    rendered="$(render "$tier" "$slot")"
    assert_equals "$(active_slot "$tier" "$rendered")" "$slot" "$tier $slot stays the one active slot beside the scrape upstreams"
    assert_equals "$(route_config_slot "$tier" "$rendered")" "$slot" "$tier $slot route reader ignores the scrape upstreams"
    active_upstream "$rendered" >/dev/null || fail "$tier $slot status reader ignores the scrape upstreams"
  done
  rendered="$(render production "$slot")"
  assert_equals "$(scrape_line "$rendered" a)" 127.0.0.1:3021 "production scrape A stays on A while $slot serves"
  assert_equals "$(scrape_line "$rendered" b)" 127.0.0.1:3023 "production scrape B stays on B while $slot serves"
  rendered="$(render sandbox "$slot")"
  assert_equals "$(scrape_line "$rendered" a)" 127.0.0.1:3022 "sandbox scrape A stays on A while $slot serves"
  assert_equals "$(scrape_line "$rendered" b)" 127.0.0.1:3024 "sandbox scrape B stays on B while $slot serves"
done
grep -Fq 'location = /metrics/slot-a {' "$test_root/rendered.conf" || fail "slot A scrape path rendered"
grep -Fq 'proxy_pass http://aihub_sandbox_slot_b/metrics;' "$test_root/rendered.conf" || fail "slot B scrape path rendered"

# A configured slot-A port reaches the slot-A scrape upstream too.
production_slot_a_port=3121
rendered="$(render production b)"
assert_equals "$(scrape_line "$rendered" a)" 127.0.0.1:3121 "configured slot-A port"
production_slot_a_port=3021

# Rollback retargets a rendered policy: the scrape upstreams keep their slots.
render_config production b "$test_root/serving-b.conf"
retarget_config production a "$test_root/serving-b.conf" "$test_root/restored-a.conf"
assert_equals "$(active_slot production "$test_root/restored-a.conf")" a "rollback restores A"
assert_equals "$(scrape_line "$test_root/restored-a.conf" a)" 127.0.0.1:3021 "rollback keeps scrape A"
assert_equals "$(scrape_line "$test_root/restored-a.conf" b)" 127.0.0.1:3023 "rollback keeps the draining B scrapeable"
assert_equals "$(grep -c '# aihub-slot-scrape' "$test_root/restored-a.conf")" 2 "rollback keeps both scrape upstreams"

# Socket on: a socket container, and a slot with no container yet, get the
# socket; a container that predates the socket keeps its port.
socket_dir=/srv/aihub/socket
slot_is_socket=true
rendered="$(render production a)"
assert_equals "$(scrape_line "$rendered" a)" unix:/srv/aihub/socket/app.sock "socket scrape A"
assert_equals "$(scrape_line "$rendered" b)" unix:/srv/aihub/socket/app-slot-b.sock "socket scrape B"
assert_equals "$(active_slot production "$rendered")" a "socket scrape upstreams are not active upstreams"
slot_is_socket=false
present_services="app"
rendered="$(render production a)"
assert_equals "$(scrape_line "$rendered" a)" 127.0.0.1:3021 "pre-socket container keeps its scrape port"
assert_equals "$(scrape_line "$rendered" b)" unix:/srv/aihub/socket/app-slot-b.sock "absent slot gets its future socket"
present_services="app app-slot-b app-sandbox app-sandbox-slot-b"
socket_dir=

printf 'blue-green upstream spec: ok\n'
