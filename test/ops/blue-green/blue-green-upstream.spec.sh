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
  port_for_slot service_for_slot slot_target retarget_config; do
  definition="$(extract "$function_name" scripts/ops/blue-green/blue-green-host.sh)"
  [[ -n "$definition" ]] || fail "$function_name is missing from blue-green-host.sh"
  eval "$definition"
done
eval "$(extract active_upstream ops/status.sh)"

production_slot_a_port=3021
sandbox_slot_a_port=3022
socket_dir=
slot_is_socket=false
slot_listens_on_socket() { [[ "$slot_is_socket" == true ]]; }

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

printf 'blue-green upstream spec: ok\n'
