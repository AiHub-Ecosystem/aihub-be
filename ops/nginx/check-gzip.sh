#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fixture="$repo_root/test/fixtures/ai-speaking/grading.response.json"
tmp="$(mktemp -d)"
backend_pid=""

cleanup() {
  nginx -s quit -p "$tmp/" -c "$tmp/nginx.conf" >/dev/null 2>&1 || true
  if [[ -n "$backend_pid" ]]; then
    kill "$backend_pid" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

for config in aihub-api.conf sandbox.conf; do
  forwarded_host='$host'
  # The API host also serves Sandbox keys, so it names the tier's host (ADR-0277).
  [[ "$config" != aihub-api.conf ]] || forwarded_host='$aihub_api_host'
  if ! grep -Fq "proxy_set_header X-Forwarded-Host $forwarded_host;" "$repo_root/ops/nginx/$config"; then
    printf '%s must overwrite X-Forwarded-Host from the routed Host.\n' "$config" >&2
    exit 1
  fi
  if [[ "$(grep -Fc 'access_log /var/log/aihub-access.log aihub_access;' "$repo_root/ops/nginx/$config")" -ne 2 ]]; then
    printf '%s must route both server blocks to the AIHUB access log.\n' "$config" >&2
    exit 1
  fi
  # Edge flood limits and upstream keepalive (#455): a limit zone and a
  # keepalive upstream must be defined once per file, every refusal must
  # answer 429 through the internal location, and Connection must be
  # cleared so HTTP/1.1 keepalive to the application is not defeated.
  for directive in 'limit_req_status 429;' 'limit_conn_status 429;' \
    'error_page 429 = /__aihub/rate-limited;' 'proxy_set_header Connection "";' \
    'keepalive 32;'; do
    if ! grep -Fq "$directive" "$repo_root/ops/nginx/$config"; then
      printf '%s must carry %s (#455).\n' "$config" "$directive" >&2
      exit 1
    fi
  done
  for zone in 'rate=600r/m;' 'rate=30r/m;' 'rate=7200r/m;'; do
    if ! grep -Fq "$zone" "$repo_root/ops/nginx/$config"; then
      printf '%s must define its %s edge zone (#455, #2598).\n' "$config" "$zone" >&2
      exit 1
    fi
  done
  # /embed/ must use its own request-rate and connection zones instead of the
  # shared API or auth ones (ADR-0283, #2598).
  expected_req_zone='aihub_embed_by_tier'
  expected_conn_zone='aihub_embed_conn_by_tier'
  expected_zone_key='$aihub_api_tier$binary_remote_addr'
  if [[ "$config" == sandbox.conf ]]; then
    expected_req_zone='aihub_sandbox_embed'
    expected_conn_zone='aihub_sandbox_embed_conn'
    expected_zone_key='$binary_remote_addr'
  fi
  if ! grep -Fq "limit_req_zone $expected_zone_key zone=${expected_req_zone}:10m rate=7200r/m;" "$repo_root/ops/nginx/$config"; then
    printf '%s must key %s by %s at rate=7200r/m (#2598).\n' "$config" "$expected_req_zone" "$expected_zone_key" >&2
    exit 1
  fi
  if ! grep -Fq "limit_conn_zone $expected_zone_key zone=${expected_conn_zone}:10m;" "$repo_root/ops/nginx/$config"; then
    printf '%s must key %s by %s (#2598).\n' "$config" "$expected_conn_zone" "$expected_zone_key" >&2
    exit 1
  fi
  embed_block="$(awk '
    /^[[:space:]]*location \^~ \/embed\/ \{[[:space:]]*$/ { in_block = 1; found = 1; next }
    in_block && /^[[:space:]]*\}[[:space:]]*$/ { in_block = 0; next }
    in_block { print }
    END { if (!found || in_block) exit 1 }
  ' "$repo_root/ops/nginx/$config")" || {
    printf '%s must define location ^~ /embed/ (#2598).\n' "$config" >&2
    exit 1
  }
  if ! grep -Fq "limit_req zone=$expected_req_zone burst=1200 nodelay;" <<<"$embed_block" ||
     ! grep -Fq "limit_conn $expected_conn_zone 400;" <<<"$embed_block"; then
    printf '%s /embed/ location must set its own limit_req and limit_conn zones (#2598).\n' "$config" >&2
    exit 1
  fi
  if grep -Eq 'add_header|error_page' <<<"$embed_block"; then
    printf '%s /embed/ location must inherit add_header and error_page (#2598).\n' "$config" >&2
    exit 1
  fi
done

sed "s#/var/log/aihub-access.log#$tmp/aihub-access.log#g" \
  "$repo_root/ops/nginx/aihub-access-logrotate" > "$tmp/aihub-access-logrotate"
grep -Fq 'create 0640 root adm' "$tmp/aihub-access-logrotate"
grep -Fq 'su root adm' "$tmp/aihub-access-logrotate"
logrotate_sha256="$(sha256sum "$repo_root/ops/nginx/aihub-access-logrotate" | cut -d ' ' -f 1)"
grep -Fq "readonly LOGROTATE_SHA256=$logrotate_sha256" \
  "$repo_root/ops/nginx/aihub-nginx-apply"
sudo chown root:root "$tmp/aihub-access-logrotate"
sudo logrotate --debug --state "$tmp/logrotate.status" \
  "$tmp/aihub-access-logrotate" >/dev/null
for directive in 'daily' 'maxsize 10M' 'ifempty' 'maxage 28' 'rotate 4'; do
  grep -Fq "$directive" "$tmp/aihub-access-logrotate"
done
if grep -Fq 'dateext' "$tmp/aihub-access-logrotate"; then
  printf 'AIHUB access log rotation must preserve numeric archive names.\n' >&2
  exit 1
fi

age_log="$tmp/aihub-access-age.log"
sed \
  -e "s#/var/log/aihub-access.log#$age_log#g" \
  -e '/postrotate/,/endscript/d' \
  "$repo_root/ops/nginx/aihub-access-logrotate" > "$tmp/aihub-access-age.logrotate"
sudo chown root:root "$tmp/aihub-access-age.logrotate"
sudo install -o root -g adm -m 0640 /dev/null "$age_log"
printf 'stale archive\n' | sudo tee "$age_log.3.gz" >/dev/null
sudo touch -d '29 days ago' "$age_log.3.gz"
printf 'recent archive\n' | sudo tee "$age_log.2.gz" >/dev/null
sudo touch -d '2 days ago' "$age_log.2.gz"
sudo logrotate --force --state "$tmp/logrotate-age.status" "$tmp/aihub-access-age.logrotate" >/dev/null
if grep -Fq 'stale archive' "$age_log".*; then
  printf 'AIHUB access log rotation retained a file past maxage.\n' >&2
  exit 1
fi
if ! grep -Fq 'recent archive' "$age_log.3.gz"; then
  printf 'AIHUB access log rotation removed recent history.\n' >&2
  exit 1
fi
install -m 0640 /dev/null "$tmp/aihub-access.log"

node -e '
  const { createServer } = require("node:net");
  const { appendFileSync, readFileSync } = require("node:fs");
  const fixture = readFileSync(process.argv[1]);
  const logPath = process.argv[2];
  const requestId = "req_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const envelope = Buffer.from(JSON.stringify({
    error: {
      code: "INVALID_REQUEST",
      message: "Request failed validation",
      request_id: requestId,
      retryable: false,
    },
  }));
  const metrics = Buffer.from("# TYPE aihub_test_metric gauge\naihub_test_metric 1\n");

  function reply(socket, status, contentType, payload) {
    socket.write(
      `HTTP/1.1 ${status} ${status === 200 ? "OK" : "Bad Request"}\r\n` +
        `Content-Type: ${contentType}\r\n` +
        `Content-Length: ${payload.length}\r\n` +
        `X-Request-Id: ${requestId}\r\n` +
        "Connection: close\r\n\r\n",
    );
    socket.end(payload);
  }

  // A raw server, not node:http, so an unusual method reaches the log instead
  // of being rejected by Node before the request handler runs.
  createServer((socket) => {
    let buffered = Buffer.alloc(0);
    function consume() {
      const headerEnd = buffered.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const head = buffered.subarray(0, headerEnd).toString("latin1");
      const [requestLine, ...headerLines] = head.split("\r\n");
      const [method, url] = requestLine.split(" ");
      const headers = {};
      for (const line of headerLines) {
        const separator = line.indexOf(":");
        if (separator !== -1) {
          headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
        }
      }
      const contentLength = Number(headers["content-length"] ?? 0);
      const total = headerEnd + 4 + contentLength;
      if (buffered.length < total) return;
      socket.off("data", onData);
      appendFileSync(logPath, `${JSON.stringify({
        host: headers.host,
        forwardedHost: headers["x-forwarded-host"],
        method,
        url,
        contentLength: headers["content-length"] ?? null,
        transferEncoding: headers["transfer-encoding"] ?? null,
        realIp: headers["x-real-ip"] ?? null,
        forwardedFor: headers["x-forwarded-for"] ?? null,
        forwardedProto: headers["x-forwarded-proto"] ?? null,
        hasAuthorization: Boolean(headers.authorization),
        bodyLength: total - headerEnd - 4,
      })}\n`);
      if (url === "/v1/%E0%A4%A") {
        reply(socket, 400, "application/json", envelope);
      } else if (url === "/metrics") {
        reply(socket, 200, "text/plain; version=0.0.4", metrics);
      } else {
        reply(socket, 200, "application/json", fixture);
      }
    }
    function onData(chunk) {
      buffered = Buffer.concat([buffered, chunk]);
      consume();
    }
    socket.on("data", onData);
  }).listen(3021, "127.0.0.1");
' "$fixture" "$tmp/upstream-headers.jsonl" &
backend_pid=$!

for _ in $(seq 1 50); do
  if curl --silent --fail http://127.0.0.1:3021/ >/dev/null; then
    break
  fi
  sleep 0.1
done
curl --silent --fail http://127.0.0.1:3021/ >/dev/null

# Load the actual API and Sandbox server blocks with TLS-only paths removed and
# high local ports substituted. The production locations and gzip directives
# stay intact. Both tiers' private scrape listeners proxy to the same test
# backend, so this proves the listener boundary, not backend routing.
sed \
  -e '/ssl_certificate/d' \
  -e '/include \/etc\/letsencrypt\/options-ssl-nginx.conf/d' \
  -e '/ssl_dhparam/d' \
  -e "s#/var/log/aihub-access.log#$tmp/aihub-access.log#g" \
  -e 's/listen 443 ssl;/listen 127.0.0.1:18080;/' \
  -e 's/listen 80;/listen 127.0.0.1:18081;/' \
  -e 's/listen 127.0.0.1:19103;/listen 127.0.0.1:18082;/' \
  "$repo_root/ops/nginx/aihub-api.conf" > "$tmp/aihub-api.conf"

sed \
  -e '/ssl_certificate/d' \
  -e '/include \/etc\/letsencrypt\/options-ssl-nginx.conf/d' \
  -e '/ssl_dhparam/d' \
  -e "s#/var/log/aihub-access.log#$tmp/aihub-access.log#g" \
  -e 's/listen 443 ssl;/listen 127.0.0.1:18083;/' \
  -e 's/listen 80;/listen 127.0.0.1:18084;/' \
  -e 's/listen 127.0.0.1:19104;/listen 127.0.0.1:18085;/' \
  -e 's#127.0.0.1:3022#127.0.0.1:3021#g' \
  "$repo_root/ops/nginx/sandbox.conf" > "$tmp/sandbox.conf"

# The same Sandbox block, trusting the loopback peer in place of Cloudflare's
# ranges, stands in for an edge peer (#2416). The real blocks above keep the
# committed ranges, so a loopback request to them is a direct, non-edge caller.
# Its zones and upstream are renamed so this copy can share one http context
# with the real Sandbox block (#455).
sed \
  -e 's/aihub_sandbox/aihub_sandbox_edge/g' \
  -e '/ssl_certificate/d' \
  -e '/include \/etc\/letsencrypt\/options-ssl-nginx.conf/d' \
  -e '/ssl_dhparam/d' \
  -e "s#/var/log/aihub-access.log#$tmp/aihub-access.log#g" \
  -e 's/listen 443 ssl;/listen 127.0.0.1:18086;/' \
  -e 's/listen 80;/listen 127.0.0.1:18087;/' \
  -e 's/listen 127.0.0.1:19104;/listen 127.0.0.1:18088;/' \
  -e 's#127.0.0.1:3022#127.0.0.1:3021#g' \
  -e '/set_real_ip_from /d' \
  -e 's/real_ip_header CF-Connecting-IP;/real_ip_header CF-Connecting-IP; set_real_ip_from 127.0.0.1;/' \
  "$repo_root/ops/nginx/sandbox.conf" > "$tmp/sandbox-edge.conf"

cat > "$tmp/nginx.conf" <<EOF
pid $tmp/nginx.pid;
error_log stderr;
events { worker_connections 64; }
http {
  # Production enables gzip globally; the API's catch-all location must still
  # keep unrelated JSON routes out of the compression scope.
  gzip on;
  gzip_types application/json;
  gzip_proxied any;
  access_log off;
  include $repo_root/ops/nginx/00-aihub-log-format.conf;
  include $tmp/aihub-api.conf;
  include $tmp/sandbox.conf;
  include $tmp/sandbox-edge.conf;
}
EOF

nginx -t -p "$tmp/" -c "$tmp/nginx.conf"
nginx -p "$tmp/" -c "$tmp/nginx.conf"

# curl rejects a malformed percent escape before it sends a request. Use raw
# sockets so the test covers the request line that reaches nginx, including
# methods other than GET and a body that must not be forwarded.
node - "$tmp" <<'NODE'
const { connect } = require('node:net');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const tmp = process.argv[2];

function raw(port, method, target, host, body = '') {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = connect({ host: '127.0.0.1', port }, () => {
      const headers = [
        `${method} ${target} HTTP/1.1`,
        `Host: ${host}`,
        'Connection: close',
      ];
      if (body) headers.push(`Content-Length: ${Buffer.byteLength(body)}`);
      // Write without end(): a half-closed socket makes nginx discard the
      // response it already produced for the rejected request line.
      socket.write(`${headers.join('\r\n')}\r\n\r\n${body}`);
    });
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error(`${method} ${port}: response timed out after ${received.length} bytes`));
    }, 10000);
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => {
      received += chunk;
    });
    socket.on('end', () => {
      clearTimeout(timeout);
      resolve(received);
    });
    socket.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function parse(response, label) {
  const split = response.indexOf('\r\n\r\n');
  if (split === -1) throw new Error(`${label}: incomplete response`);
  const head = response.slice(0, split);
  const body = response.slice(split + 4);
  const status = Number(head.match(/^HTTP\/1\.1 (\d+)/)?.[1]);
  const headers = Object.fromEntries(
    head
      .split('\r\n')
      .slice(1)
      .map((line) => line.split(': '))
      .filter(([name]) => name)
      .map(([name, ...value]) => [name.toLowerCase(), value.join(': ')]),
  );
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error(`${label}: response is not JSON: ${body.slice(0, 200)}`);
  }
  if (status !== 400) throw new Error(`${label}: expected 400, got ${status}`);
  if (!headers['content-type']?.includes('application/json')) {
    throw new Error(`${label}: expected JSON content type, got ${headers['content-type']}`);
  }
  if (payload.error?.code !== 'INVALID_REQUEST' ||
      payload.error?.message !== 'Request failed validation' ||
      payload.error?.retryable !== false ||
      !/^req_[0-9A-HJKMNP-TV-Z]{26}$/.test(payload.error?.request_id ?? '')) {
    throw new Error(`${label}: unexpected envelope: ${body.slice(0, 300)}`);
  }
  if (headers['x-request-id'] !== payload.error.request_id) {
    throw new Error(`${label}: X-Request-Id does not match the envelope`);
  }
  if (/FST_ERR|%E0|Request failed validation.*%/.test(body)) {
    throw new Error(`${label}: response echoed framework or path detail`);
  }
}

const requests = [
  ['GET', 18080, '/v1/%E0%A4%A?private=1', 'api.aihubproduction.com', ''],
  ['POST', 18080, '/v1/%E0%A4%A', 'api.aihubproduction.com', 'body-must-not-forward'],
  ['GARBAGE', 18080, '/v1/%E0%A4%A', 'api.aihubproduction.com', ''],
  ['GET', 18083, '/v1/%E0%A4%A', 'sandbox.aihubproduction.com', ''],
];

(async () => {
  for (const [method, port, target, host, body] of requests) {
    parse(await raw(port, method, target, host, body), `${method} ${port}`);
  }
  const direct = await raw(18080, 'GET', '/__aihub/bad-request', 'api.aihubproduction.com');
  if (!/^HTTP\/1\.1 404 /.test(direct)) {
    throw new Error(`direct internal location: expected 404, got ${direct.split('\r\n', 1)[0]}`);
  }
  const records = readFileSync(join(tmp, 'upstream-headers.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  const malformed = records.filter((record) => record.url === '/v1/%E0%A4%A');
  const expected = [
    ['GET', 'api.aihubproduction.com', 'api.aihubproduction.com'],
    ['POST', 'api.aihubproduction.com', 'api.aihubproduction.com'],
    ['GARBAGE', 'api.aihubproduction.com', 'api.aihubproduction.com'],
    ['GET', 'sandbox.aihubproduction.com', 'sandbox.aihubproduction.com'],
  ];
  if (malformed.length !== expected.length) {
    throw new Error(`expected ${expected.length} malformed upstream requests, got ${malformed.length}`);
  }
  malformed.forEach((record, index) => {
    const [method, host, forwardedHost] = expected[index];
    if (record.method !== method || record.host !== host || record.forwardedHost !== forwardedHost) {
      throw new Error(`upstream request ${index} was ${record.method} ${record.host}/${record.forwardedHost}, expected ${method} ${host}/${forwardedHost}`);
    }
    if (record.contentLength !== null || record.transferEncoding !== null || record.bodyLength !== 0) {
      throw new Error(`upstream request ${index} forwarded body metadata: ${JSON.stringify(record)}`);
    }
    if (record.realIp !== '127.0.0.1' ||
        record.forwardedFor !== '127.0.0.1' ||
        record.forwardedProto !== 'http') {
      throw new Error(`upstream request ${index} has unexpected proxy headers: ${JSON.stringify(record)}`);
    }
  });
  if (records.some((record) => record.url === '/__aihub/bad-request')) {
    throw new Error('direct internal-location request reached the application');
  }
  const access = readFileSync(join(tmp, 'aihub-access.log'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  const malformedAccess = access.filter((record) => record.path === '/v1/%E0%A4%A' && record.status === 400);
  if (malformedAccess.length !== 4 ||
      malformedAccess.map((record) => record.method).join(',') !== 'GET,POST,GARBAGE,GET' ||
      malformedAccess.some((record) => record.request_id !== 'req_01ARZ3NDEKTSV4RRFFQ69G5FAV')) {
    throw new Error(`unexpected malformed access records: ${JSON.stringify(malformedAccess)}`);
  }
  if (access.some((record) => JSON.stringify(record).includes('private=1'))) {
    throw new Error('malformed request query string reached the access log');
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
NODE

curl --silent --show-error -o /dev/null \
  -H 'Host: api.aihubproduction.com' \
  -H 'X-Forwarded-Host: sandbox.aihubproduction.com' \
  'http://127.0.0.1:18080/host-header-check?private-query-marker=do-not-log'
node -e '
  const { readFileSync } = require("node:fs");
  const requests = readFileSync(process.argv[1], "utf8").trim().split("\n");
  const forwarded = JSON.parse(requests.at(-1));
  if (forwarded.host !== "api.aihubproduction.com" ||
      forwarded.forwardedHost !== "api.aihubproduction.com") {
    throw new Error(`Nginx forwarded caller-controlled host: ${JSON.stringify(forwarded)}`);
  }
  const accessLines = readFileSync(process.argv[2], "utf8").trim().split("\n");
  const access = JSON.parse(accessLines.at(-1));
  const expectedKeys = ["timestamp", "client_ip", "request_id", "method", "path", "status", "request_completion", "bytes_sent"];
  if (JSON.stringify(Object.keys(access).sort()) !== JSON.stringify(expectedKeys.sort()) ||
      !Number.isFinite(access.timestamp) ||
      access.client_ip !== "127.0.0.1" ||
      access.request_id !== "req_01ARZ3NDEKTSV4RRFFQ69G5FAV" ||
      access.method !== "GET" ||
      access.path !== "/host-header-check" ||
      access.status !== 200 ||
      access.request_completion !== true ||
      !Number.isSafeInteger(access.bytes_sent) ||
      access.bytes_sent <= 0 ||
      JSON.stringify(access).includes("private-query-marker")) {
    throw new Error(`Unexpected AIHUB access record: ${JSON.stringify(access)}`);
  }
' "$tmp/upstream-headers.jsonl" "$tmp/aihub-access.log"
test "$(stat -c '%a' "$tmp/aihub-access.log")" = 640

for route in grading grading-json; do
  headers="$tmp/$route.headers"
  compressed="$tmp/$route.gz"
  decoded="$tmp/$route.json"
  curl --silent --show-error -D "$headers" -o "$compressed" \
    -H 'Accept-Encoding: gzip' -X POST \
    "http://127.0.0.1:18080/v1/ielts/speaking/$route"
  grep -Eiq '^Content-Encoding: gzip' "$headers"
  grep -Eiq '^Vary:.*Accept-Encoding' "$headers"
  gzip -dc "$compressed" > "$decoded"
  cmp "$fixture" "$decoded"
  test "$(wc -c < "$compressed")" -lt "$(wc -c < "$fixture")"
done

curl --silent --show-error -D "$tmp/other.headers" -o /dev/null \
  -H 'Accept-Encoding: gzip' http://127.0.0.1:18080/health
if grep -Eiq '^Content-Encoding: gzip' "$tmp/other.headers"; then
  printf 'Unexpected gzip outside the two Speaking grading routes.\n' >&2
  exit 1
fi

curl --silent --show-error --fail http://127.0.0.1:18082/metrics > "$tmp/private-metrics.prom"
grep -Fxq 'aihub_test_metric 1' "$tmp/private-metrics.prom"
if curl --silent --show-error -o /dev/null -w '%{http_code}' \
  -H 'Host: api.aihubproduction.com' http://127.0.0.1:18080/metrics | grep -Fxq '200'; then
  printf 'The public API listener unexpectedly exposed /metrics.\n' >&2
  exit 1
fi
if curl --silent --show-error -o /dev/null -w '%{http_code}' \
  http://127.0.0.1:18082/health | grep -Fxq '200'; then
  printf 'The private scrape listener unexpectedly proxied a non-metrics path.\n' >&2
  exit 1
fi

curl --silent --show-error --fail http://127.0.0.1:18085/metrics > "$tmp/sandbox-private-metrics.prom"
grep -Fxq 'aihub_test_metric 1' "$tmp/sandbox-private-metrics.prom"
if curl --silent --show-error -o /dev/null -w '%{http_code}' \
  -H 'Host: sandbox.aihubproduction.com' http://127.0.0.1:18083/metrics | grep -Fxq '200'; then
  printf 'The public Sandbox listener unexpectedly exposed /metrics.\n' >&2
  exit 1
fi
if curl --silent --show-error -o /dev/null -w '%{http_code}' \
  http://127.0.0.1:18085/health | grep -Fxq '200'; then
  printf 'The private Sandbox scrape listener unexpectedly proxied a non-metrics path.\n' >&2
  exit 1
fi

# Per-slot scrape paths (#2313). Slot A of each tier reaches the test backend on
# its slot-A port; nothing listens on slot B, which answers 200 with only the
# unavailable gauge, so an expected stopped slot stays a healthy scrape.
for listener in 18082 18085; do
  curl --silent --show-error --fail "http://127.0.0.1:${listener}/metrics/slot-a" > "$tmp/slot-a.prom"
  grep -Fxq 'aihub_test_metric 1' "$tmp/slot-a.prom"
  if grep -Fq aihub_scrape_slot_process_unavailable "$tmp/slot-a.prom"; then
    printf 'Listener %s reported a running slot A as unavailable.\n' "$listener" >&2
    exit 1
  fi
  curl --silent --show-error --fail --dump-header "$tmp/slot-b.headers" \
    "http://127.0.0.1:${listener}/metrics/slot-b" > "$tmp/slot-b.prom"
  grep -Fxq 'aihub_scrape_slot_process_unavailable 1' "$tmp/slot-b.prom"
  grep -Fxq '# TYPE aihub_scrape_slot_process_unavailable gauge' "$tmp/slot-b.prom"
  grep -iq '^content-type: text/plain; version=0.0.4' "$tmp/slot-b.headers"
  if grep -Fq aihub_test_metric "$tmp/slot-b.prom"; then
    printf 'Listener %s served another slot on slot B.\n' "$listener" >&2
    exit 1
  fi
done

# A CF-Connecting-IP from a peer outside Cloudflare's ranges is ignored by both
# hosts. From an edge peer it becomes the caller nginx logs and appends, so the
# application's rightmost X-Forwarded-For entry is the caller, not the edge.
for port in 18080 18083 18086; do
  curl --silent --show-error -o /dev/null \
    -H 'CF-Connecting-IP: 198.51.100.7' -H 'X-Forwarded-For: 203.0.113.9' \
    "http://127.0.0.1:$port/edge-address-check-$port"
done
node -e '
  const { readFileSync } = require("node:fs");
  const read = (path) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const upstream = read(process.argv[1]);
  const access = read(process.argv[2]);
  const expected = {
    18080: ["127.0.0.1", "203.0.113.9, 127.0.0.1"],
    18083: ["127.0.0.1", "203.0.113.9, 127.0.0.1"],
    18086: ["198.51.100.7", "203.0.113.9, 198.51.100.7"],
  };
  for (const [port, [caller, forwardedFor]] of Object.entries(expected)) {
    const path = `/edge-address-check-${port}`;
    const forwarded = upstream.find((record) => record.url === path);
    const logged = access.find((record) => record.path === path);
    if (forwarded?.realIp !== caller || forwarded?.forwardedFor !== forwardedFor || logged?.client_ip !== caller) {
      throw new Error(`${path}: expected caller ${caller}, got ${JSON.stringify({ forwarded, logged })}`);
    }
  }
' "$tmp/upstream-headers.jsonl" "$tmp/aihub-access.log"

# Edge flood limits (#455), exercised last because they spend the edge
# block's auth-zone budget. The edge block trusts the loopback peer, so
# CF-Connecting-IP picks the limited address: one address floods the
# unauthenticated login route past burst 20 at 30/min and is refused at
# the edge with the application envelope, while a second address keeps
# being served. Refused requests never reach the stub upstream.
: > "$tmp/rate-limited.codes"
for _ in $(seq 1 60); do
  code="$(curl --silent --show-error -o /dev/null -w '%{http_code}' \
    -H 'CF-Connecting-IP: 198.51.100.21' -X POST \
    http://127.0.0.1:18086/v1/auth/login)"
  printf '%s\n' "$code" >> "$tmp/rate-limited.codes"
done
grep -Fxq '429' "$tmp/rate-limited.codes" || {
  printf 'edge flood produced no 429; codes follow\n' >&2
  cat "$tmp/rate-limited.codes" >&2
  exit 1
}
curl --silent --show-error -D "$tmp/rate-limited.headers" -o "$tmp/rate-limited.json" \
  -H 'CF-Connecting-IP: 198.51.100.21' -X POST \
  http://127.0.0.1:18086/v1/auth/login
for pattern in '^HTTP/1\.1 429 ' '^Retry-After: 60' '^X-AIHUB-Edge-Block: rate-limited' \
  '^Content-Type: application/json'; do
  grep -Eiq "$pattern" "$tmp/rate-limited.headers" || {
    printf 'edge refusal headers missing %s; headers follow\n' "$pattern" >&2
    cat "$tmp/rate-limited.headers" >&2
    exit 1
  }
done
node -e '
  const { readFileSync } = require("node:fs");
  const payload = JSON.parse(readFileSync(process.argv[1], "utf8"));
  const error = payload.error ?? {};
  if (error.code !== "RATE_LIMITED" ||
      error.message !== "Too many requests" ||
      error.retryable !== true ||
      error.retry_after_ms !== 60000 ||
      !/^[0-9a-f]{32}$/.test(error.request_id ?? "")) {
    throw new Error(`Unexpected edge rate-limit envelope: ${JSON.stringify(payload)}`);
  }
' "$tmp/rate-limited.json"
second_code="$(curl --silent --show-error -o /dev/null -w '%{http_code}' \
  -H 'CF-Connecting-IP: 198.51.100.22' -X POST \
  http://127.0.0.1:18086/v1/auth/login)"
test "$second_code" = 200 || {
  printf 'second address got %s, expected 200\n' "$second_code" >&2
  exit 1
}
direct_code="$(curl --silent --show-error -o /dev/null -w '%{http_code}' \
  -H 'Host: sandbox.aihubproduction.com' \
  http://127.0.0.1:18086/__aihub/rate-limited)"
test "$direct_code" = 404 || {
  printf 'direct rate-limited location got %s, expected 404\n' "$direct_code" >&2
  exit 1
}
node -e '
  const { readFileSync } = require("node:fs");
  const read = (path) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const upstream = read(process.argv[1]);
  const access = read(process.argv[2]);
  const refused = access.filter((record) =>
    record.path === "/v1/auth/login" && record.status === 429 &&
    record.client_ip === "198.51.100.21");
  if (refused.length === 0) {
    throw new Error("edge refusals missing from the AIHUB access log");
  }
  const reachedUpstream = upstream.filter((record) => record.url === "/v1/auth/login");
  if (reachedUpstream.length >= 60 ||
      !reachedUpstream.some((record) => record.realIp === "198.51.100.22")) {
    throw new Error(`flood reached the upstream ${reachedUpstream.length} times; the second address was not served`);
  }
' "$tmp/upstream-headers.jsonl" "$tmp/aihub-access.log"

# Dedicated /embed/ edge limits (#2598): send 160 rapid requests (> shared API
# burst of 120) from one client address on both virtual hosts; every request
# must succeed, HSTS and proxy headers must inherit/match, /health from the
# same address must still succeed (proving the shared API zone was not spent),
# and the Authorization token must be forwarded without reaching the access log.
node - "$tmp" <<'NODE'
const { request } = require('node:http');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const tmp = process.argv[2];

function send(port, path, headers) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { Connection: 'close', ...headers } },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      },
    );
    req.setTimeout(10000, () => req.destroy(new Error(`timeout on ${port}${path}`)));
    req.on('error', reject);
    req.end();
  });
}

async function burst(port, path, headers, count) {
  const results = [];
  const batchSize = 15; // keep client+upstream sockets under worker_connections 64
  for (let i = 0; i < count; i += batchSize) {
    const batch = Array.from({ length: Math.min(batchSize, count - i) }, () => send(port, path, headers));
    results.push(...(await Promise.all(batch)));
  }
  return results;
}

(async () => {
  const sandboxToken = 'embed-sandbox-token-do-not-log';
  const apiToken = 'embed-api-token-do-not-log';
  const embedPath = '/embed/writing-micro/v1/session/exercise';

  const sandboxResults = await burst(
    18086,
    embedPath,
    {
      Host: 'sandbox.aihubproduction.com',
      'CF-Connecting-IP': '198.51.100.23',
      Authorization: `Bearer ${sandboxToken}`,
    },
    160,
  );
  if (sandboxResults.some((res) => res.status !== 200)) {
    throw new Error(`sandbox /embed/ burst failed: statuses=${JSON.stringify(sandboxResults.map((r) => r.status).filter((s) => s !== 200))}`);
  }
  if (sandboxResults[0].headers['strict-transport-security'] !== 'max-age=15552000') {
    throw new Error('sandbox /embed/ response lost inherited HSTS header');
  }
  const sandboxHealth = await send(18086, '/health', {
    Host: 'sandbox.aihubproduction.com',
    'CF-Connecting-IP': '198.51.100.23',
  });
  if (sandboxHealth.status !== 200) {
    throw new Error(`sandbox /health after /embed/ burst returned ${sandboxHealth.status}`);
  }

  const apiResults = await burst(
    18080,
    embedPath,
    {
      Host: 'api.aihubproduction.com',
      'X-Forwarded-Host': 'sandbox.aihubproduction.com',
      'Accept-Encoding': 'gzip',
      Authorization: `Bearer ${apiToken}`,
    },
    160,
  );
  if (apiResults.some((res) => res.status !== 200)) {
    throw new Error(`api /embed/ burst failed: statuses=${JSON.stringify(apiResults.map((r) => r.status).filter((s) => s !== 200))}`);
  }
  if (apiResults[0].headers['strict-transport-security'] !== 'max-age=15552000') {
    throw new Error('api /embed/ response lost inherited HSTS header');
  }
  if (/gzip/i.test(apiResults[0].headers['content-encoding'] ?? '')) {
    throw new Error('api /embed/ response unexpectedly enabled gzip');
  }
  const apiHealth = await send(18080, '/health', { Host: 'api.aihubproduction.com' });
  if (apiHealth.status !== 200) {
    throw new Error(`api /health after /embed/ burst returned ${apiHealth.status}`);
  }

  const upstream = readFileSync(join(tmp, 'upstream-headers.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  const embedUpstream = upstream.filter((record) => record.url === embedPath);
  if (embedUpstream.length !== 320 || embedUpstream.some((record) => !record.hasAuthorization)) {
    throw new Error(`expected 320 /embed/ upstream requests carrying Authorization, got ${embedUpstream.length}`);
  }
  const apiEmbedUpstream = embedUpstream.filter((record) => record.host === 'api.aihubproduction.com');
  if (apiEmbedUpstream.length !== 160 || apiEmbedUpstream.some((record) => record.forwardedHost !== 'api.aihubproduction.com')) {
    throw new Error('api /embed/ requests did not keep server-level Host/X-Forwarded-Host headers');
  }

  const accessRaw = readFileSync(join(tmp, 'aihub-access.log'), 'utf8');
  if (accessRaw.includes(sandboxToken) || accessRaw.includes(apiToken)) {
    throw new Error('embed Authorization token reached the AIHUB access log');
  }
  const access = accessRaw.trim().split('\n').map((line) => JSON.parse(line));
  if (access.filter((record) => record.path === embedPath && record.status === 200).length !== 320) {
    throw new Error('expected 320 /embed/ 200 records in the AIHUB access log');
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
NODE
