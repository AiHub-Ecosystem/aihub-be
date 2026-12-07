#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../../../.."
source test/ops/blue-green/blue-green-spec-helpers.sh
source scripts/ops/blue-green/rate-counter-cutover.sh
mkdir -p temp
test_root="$(mktemp -d "$PWD/temp/route-ingress.XXXXXX")"
server_pid= nginx_id=
cleanup() {
  [[ -z "$server_pid" ]] || { kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; }
  [[ -z "$nginx_id" ]] || docker rm -f "$nginx_id" >/dev/null
  rm -rf -- "$test_root"
  rmdir temp 2>/dev/null || true
}
trap cleanup EXIT
STATE_DIR="$test_root/state"
mkdir -p "$STATE_DIR"
cat >"$test_root/server.cjs" <<'NODE'
const fs = require('node:fs');
const http = require('node:http');
const root = process.argv[2];
const server = http.createServer((request, response) => {
  fs.appendFileSync(`${root}/requests`, `${request.url}\n`);
  const failure = fs.readFileSync(`${root}/failure`, 'utf8').trim();
  response.writeHead(request.url === '/health' && failure !== 'process' ? 200 : 503);
  response.end(JSON.stringify({dependencies: {[failure]: 'down'}}));
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(`${root}/port`, String(server.address().port)));
NODE
printf 'postgres\n' >"$test_root/failure"
node "$test_root/server.cjs" "$test_root" &
server_pid=$!
# real-timer-ok: wait for the real HTTP listener to publish its ephemeral port.
for attempt in {1..100}; do [[ -s "$test_root/port" ]] && break; sleep 0.1; done
port="$(cat "$test_root/port")"
printf 'proxy_pass http://127.0.0.1:%s;\n' "$port" >"$test_root/port.conf"
for failure in postgres redis; do
  printf '%s\n' "$failure" >"$test_root/failure"
  probe_slot_health production "$test_root/port.conf" || fail "$failure outage must not fail liveness"
done
printf 'process\n' >"$test_root/failure"
assert_fails probe_slot_health production "$test_root/port.conf"
assert_lacks "$test_root/requests" /ready 'only static liveness is requested'
assert_equals "$(wc -l <"$test_root/requests" | tr -d ' ')" 3 'one health request per probe'

timeout() {
  printf '%s\n' "$*" >>"$test_root/timeouts"
  while [[ "$1" == --* ]]; do shift; done
  [[ "$1" == 5s || "$1" == 8s ]] || fail 'socket probe deadline is not bounded'
  shift
  "$@"
}
sudo() {
  printf '%s\n' "$*" >>"$test_root/docker-calls"
  if [[ "$*" == *'docker ps '* ]]; then printf 'active-id\n';
  elif [[ "$*" == *'docker exec active-id node -e'* ]]; then printf '%s\n' "${socket_outcome:-success}";
  else fail "unexpected Docker invocation: $*"; fi
}
printf 'proxy_pass http://unix:/host/sockets/app-sandbox-slot-b.sock;\n' >"$test_root/socket.conf"
probe_slot_health sandbox "$test_root/socket.conf" || fail 'socket liveness'
assert_contains "$test_root/docker-calls" 'label=com.docker.compose.service=app-sandbox-slot-b' 'active socket service'
assert_contains "$test_root/docker-calls" '/run/aihub-sock/app-sandbox-slot-b.sock' 'container socket path'
assert_contains "$test_root/docker-calls" 'path: "/health"' 'socket health path'
assert_lacks "$test_root/docker-calls" /ready 'socket does not probe readiness'
socket_outcome=failed
assert_fails probe_slot_health sandbox "$test_root/socket.conf"
unset -f sudo timeout

if [[ "${ROUTE_WITHDRAWAL_REQUIRE_RUNTIME:-0}" != 1 ]]; then
  printf 'PASS ingress probes (set ROUTE_WITHDRAWAL_REQUIRE_RUNTIME=1 for real nginx)\n'
  exit 0
fi
cat >"$test_root/site.conf" <<'NGINX'
server {
    listen 80;
    server_name withdrawn.test;
    add_header Strict-Transport-Security "max-age=15552000" always;
    location / { return 200 'serving'; }
    location = /metrics { return 404; }
    location = /ready { return 404; }
}
server {
    listen 127.0.0.1:19103;
    server_name _;
    location = /metrics { return 200 'private metrics'; }
}
server {
    listen 8080;
    server_name withdrawn.test;
    return 301 https://$host$request_uri;
}
NGINX
printf 'a\n' >"$STATE_DIR/route-withdrawn-production"
render_route_withdrawal production a "$test_root/site.conf"
assert_equals "$(grep -c '# aihub-route-withdrawn-begin' "$test_root/site.conf")" 1 'only public serving block is withdrawn'
{ printf 'events {}\nhttp {\n'; cat "$test_root/site.conf"; printf '}\n'; } >"$test_root/nginx.conf"
bind_dir="$test_root"
if command -v cygpath >/dev/null; then bind_dir="$(cygpath -w "$test_root")"; fi
nginx_id="$(MSYS_NO_PATHCONV=1 docker run -d --mount "type=bind,src=$bind_dir/nginx.conf,dst=/etc/nginx/nginx.conf,readonly" -p 127.0.0.1::80 -p 127.0.0.1::8080 nginx:1.28.3-alpine)"
port="$(docker port "$nginx_id" 80/tcp | sed 's/.*://')"
redirect_port="$(docker port "$nginx_id" 8080/tcp | sed 's/.*://')"
for attempt in {1..50}; do
  curl -s --max-time 1 "http://127.0.0.1:$port/health" >/dev/null && break
  # real-timer-ok: wait for the real nginx container to start accepting HTTP.
  sleep 0.1
done
for path in /health /ready /metrics /v1/auth/session /unknown; do
  code="$(curl -s -X POST -D "$test_root/headers" -o "$test_root/body" -w '%{http_code}' -H 'Host: withdrawn.test' "http://127.0.0.1:$port$path")"
  assert_equals "$code" 503 "withdrawn $path"
  assert_contains "$test_root/headers" 'Retry-After: 120' 'retry hint'
  assert_contains "$test_root/headers" 'X-AIHUB-Route-Withdrawn: true' 'withdrawal marker'
  assert_contains "$test_root/headers" 'Strict-Transport-Security:' 'HSTS retained'
  assert_contains "$test_root/body" '"code":"AI_SERVICE_UNAVAILABLE"' 'public error'
  assert_contains "$test_root/body" '"retryable":true' 'retryable'
done
assert_equals "$(MSYS_NO_PATHCONV=1 docker exec "$nginx_id" wget -qO- http://127.0.0.1:19103/metrics)" 'private metrics' 'withdrawal preserves loopback scraping'
assert_equals "$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' -H 'Host: withdrawn.test' "http://127.0.0.1:$redirect_port/health")" 301 'withdrawal preserves HTTP redirect'
touch "$STATE_DIR/rate-maintenance-production"
render_route_withdrawal production a "$test_root/site.conf"
render_rate_maintenance production "$test_root/site.conf"
{ printf 'events {}\nhttp {\n'; cat "$test_root/site.conf"; printf '}\n'; } >"$test_root/nginx.conf"
MSYS_NO_PATHCONV=1 docker exec "$nginx_id" nginx -t
docker exec "$nginx_id" nginx -s reload
# Old and new nginx workers overlap during a reload, so assert on the responses
# that satisfied the wait, never on a further request that may reach an old one.
for attempt in {1..50}; do
  headers="$(curl -si -H 'Host: withdrawn.test' "http://127.0.0.1:$port/v1/auth/session")"
  health="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: withdrawn.test' "http://127.0.0.1:$port/health")"
  [[ "$headers" == *'X-AIHUB-Rate-Maintenance: true'* && "$health" == 200 ]] && break
  # real-timer-ok: wait for nginx reload to retire the old serving workers.
  sleep 0.1
done
assert_equals "$health" 200 'maintenance health exception'
[[ "$headers" == *'X-AIHUB-Rate-Maintenance: true'* ]] || fail 'maintenance handler not served'
[[ "$headers" != *X-AIHUB-Route-Withdrawn* ]] || fail 'both maintenance handlers rendered'
printf 'PASS ingress probes and real nginx withdrawal/maintenance\n'
