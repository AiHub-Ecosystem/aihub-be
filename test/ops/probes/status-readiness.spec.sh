#!/usr/bin/env bash
# Exercises ops/status.sh with stubbed Docker and readiness responses.
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
test_root="$(mktemp -d)"
trap 'rm -rf -- "$test_root"' EXIT

bin_dir="$test_root/bin"
config_dir="$test_root/nginx"
app_log_dir="$test_root/app-logs"
rsyslog_config_path="$test_root/30-aihub-app-logs.conf"
mkdir -p "$bin_dir" "$config_dir" "$app_log_dir"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_contains() {
  [[ "$1" == *"$2"* ]] || fail "expected output to contain: $2"
}

assert_not_contains() {
  [[ "$1" != *"$2"* ]] || fail "expected output not to contain: $2"
}

cat >"$bin_dir/sudo" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -n ]] && shift
exec "$@"
STUB

cat >"$bin_dir/docker" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  ps)
    case "$*" in
      *publish=3021*) printf 'production-container\n' ;;
      *publish=3022*) printf 'sandbox-container\n' ;;
      *) exit 1 ;;
    esac
    ;;
  inspect)
    if [[ "$2" == --format ]]; then
      case "$4" in
        production-container) printf 'app\n' ;;
        sandbox-container) printf 'app-sandbox\n' ;;
        *) exit 1 ;;
      esac
    elif [[ "$3" == --format ]]; then
      case "$4" in
        '{{.HostConfig.LogConfig.Type}}') printf '%s\n' "${FAKE_DOCKER_DRIVER:-json-file}" ;;
        *) printf '0123456789abcdef0123456789abcdef01234567 running healthy 0 %s\n' "${FAKE_DOCKER_STARTED_AT:-2026-10-21T00:00:00Z}" ;;
      esac
    else
      exit 1
    fi
    ;;
  logs)
    if [[ "${FAKE_DOCKER_DRIVER:-json-file}" == syslog ]]; then
      printf 'Error response from daemon: configured logging driver does not support reading\n' >&2
    elif [[ -n "${FAKE_DOCKER_LOG_LINES:-}" ]]; then
      printf '%s\n' "$FAKE_DOCKER_LOG_LINES"
    fi
    ;;
  exec)
    shift 2
    [[ "$1" == node ]] || exit 1
    shift
    exec node --require "$FAKE_FETCH_SHIM" "$@"
    ;;
  *) exit 1 ;;
esac
STUB

cat >"$test_root/fetch-stub.cjs" <<'STUB'
globalThis.fetch = async (url, { signal } = {}) => {
  if (url.endsWith('/health')) return new Response(null, { status: 200 });
  if (!url.endsWith('/ready')) return new Response(null, { status: 404 });
  if (process.env.FAKE_READY_MODE === 'timeout') {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }
  return new Response(process.env.FAKE_READY_BODY ?? '', {
    status: Number(process.env.FAKE_READY_STATUS ?? 200),
  });
};
STUB

chmod 755 "$bin_dir/sudo" "$bin_dir/docker"
fetch_shim="$test_root/fetch-stub.cjs"
case "$(uname -s)" in
  MINGW* | MSYS*) fetch_shim="$(cygpath -w "$fetch_shim")" ;;
esac

printf 'server {\n  location / {\n    proxy_pass http://127.0.0.1:3021;\n  }\n  location = /__aihub/bad-request {\n    proxy_pass http://127.0.0.1:3021/v1/%%E0%%A4%%A;\n  }\n}\n' \
  >"$config_dir/aihub-api.conf"
printf 'server {\n  location / {\n    proxy_pass http://127.0.0.1:3022;\n  }\n  location = /__aihub/bad-request {\n    proxy_pass http://127.0.0.1:3022/v1/%%E0%%A4%%A;\n  }\n}\n' \
  >"$config_dir/sandbox.conf"

# Redirect only the two host nginx paths so the real status script can run
# against temporary fixtures without needing access to /etc/nginx.
sed "s|/etc/nginx/conf.d|$config_dir|g" "$repository_root/ops/status.sh" \
  >"$test_root/status.sh"

expected_revision=0123456789abcdef0123456789abcdef01234567
all_up='{"status":"ok","dependencies":{"runtime-postgres":"up","control-plane-write-postgres":"up","control-plane-read-postgres":"up","redis":"up"}}'
one_down='{"status":"ok","dependencies":{"runtime-postgres":"up","control-plane-write-postgres":"up","control-plane-read-postgres":"down","redis":"up"}}'
missing_runtime='{"status":"ok","dependencies":{"redis":"up"}}'
missing_redis='{"status":"ok","dependencies":{"runtime-postgres":"up"}}'

run_status() {
  local mode="$1" http_status="$2" body="$3" log_driver="${4:-json-file}"
  local started_at="${5:-2026-10-21T00:00:00Z}"
  if output="$(PATH="$bin_dir:$PATH" \
    FAKE_FETCH_SHIM="$fetch_shim" \
    FAKE_DOCKER_DRIVER="$log_driver" \
    FAKE_DOCKER_LOG_LINES="${FAKE_DOCKER_LOG_LINES:-}" \
    FAKE_DOCKER_STARTED_AT="$started_at" \
    AIHUB_APP_LOG_DIR="$app_log_dir" \
    AIHUB_RSYSLOG_CONFIG_PATH="$rsyslog_config_path" \
    FAKE_READY_MODE="$mode" \
    FAKE_READY_STATUS="$http_status" \
    FAKE_READY_BODY="$body" \
    bash "$test_root/status.sh" "$expected_revision")"; then
    exit_code=0
  else
    exit_code=$?
  fi
}

expected_dependencies='readiness_dependencies=runtime-postgres=up,control-plane-write-postgres=up,control-plane-read-postgres=up,redis=up'
run_status normal 200 "$all_up"
[[ "$exit_code" == 0 ]] || fail "all-up status exited $exit_code"
assert_contains "$output" "production ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200 $expected_dependencies"
assert_contains "$output" "sandbox    ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200 $expected_dependencies"

assert_not_contains "$output" 'expected='

other_revision=89abcdef89abcdef89abcdef89abcdef89abcdef
if output="$(PATH="$bin_dir:$PATH" \
  FAKE_FETCH_SHIM="$fetch_shim" \
  FAKE_READY_MODE=normal \
  FAKE_READY_STATUS=200 \
  FAKE_READY_BODY="$all_up" \
  bash "$test_root/status.sh" "$other_revision")"; then
  fail "a container on another commit exited 0"
fi
assert_contains "$output" 'production FAIL revision=0123456'
assert_contains "$output" ' expected=89abcde'

run_status normal 200 "$one_down"
[[ "$exit_code" == 1 ]] || fail "one dependency down exited $exit_code"
assert_contains "$output" 'production FAIL'
assert_contains "$output" 'sandbox    FAIL'
assert_contains "$output" 'readiness_probe=200 readiness_dependencies=runtime-postgres=up,control-plane-write-postgres=up,control-plane-read-postgres=down,redis=up'

run_status normal 503 "$all_up"
[[ "$exit_code" == 1 ]] || fail "non-200 readiness response exited $exit_code"
assert_contains "$output" 'readiness_probe=503 readiness_dependencies=runtime-postgres=up,control-plane-write-postgres=up,control-plane-read-postgres=up,redis=up'

run_status timeout 200 ''
[[ "$exit_code" == 1 ]] || fail "readiness timeout exited $exit_code"
assert_contains "$output" 'readiness_probe=ERR readiness_dependencies=unavailable'

run_status normal 200 '{malformed-response-secret=must-not-leak'
[[ "$exit_code" == 1 ]] || fail "malformed readiness response exited $exit_code"
assert_contains "$output" 'readiness_probe=200 readiness_dependencies=unavailable'
assert_not_contains "$output" 'malformed-response-secret'
assert_contains "$output" 'production FAIL revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200 readiness_dependencies=unavailable restarts=0 errors=0 since='

app_log_started_at='2026-10-21T00:00:00Z'
app_log_started_ms="$(date -u -d "$app_log_started_at" +%s%3N)"
printf '{"time":%s,"level":"error","msg":"old container failure"}\n' \
  "$((app_log_started_ms - 1))" >"$app_log_dir/aihub-app-production.log"
printf '{"time":%s,"level":"error","msg":"current container failure"}\n' \
  "$((app_log_started_ms + 1))" >"$app_log_dir/aihub-app-production.log.1"
gzip -c "$app_log_dir/aihub-app-production.log.1" \
  >"$app_log_dir/aihub-app-production.log.1.gz"
rm -f -- "$app_log_dir/aihub-app-production.log.1"
printf '{"time":%s,"level":"info","msg":"sandbox startup"}\n' \
  "$((app_log_started_ms - 1))" >"$app_log_dir/aihub-app-sandbox.log"
printf '{"time":%s,"level":"info","msg":"error_code is a field name"}\n' \
  "$((app_log_started_ms + 1))" >>"$app_log_dir/aihub-app-sandbox.log"

run_status normal 200 "$all_up" syslog "$app_log_started_at"
[[ "$exit_code" == 0 ]] || fail "syslog status exited $exit_code"
assert_contains "$output" 'production ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=1 since=2026-10-21T00:00:00Z'
assert_contains "$output" 'sandbox    ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=0 since=2026-10-21T00:00:00Z'

run_status normal 200 "$all_up" syslog '2026-10-20T00:00:00Z'
[[ "$exit_code" == 0 ]] || fail "incomplete syslog window affected health verdict"
assert_contains "$output" 'production ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=unavailable since=2026-10-20T00:00:00Z'
assert_not_contains "$output" 'errors=1 since=2026-10-20T00:00:00Z'

printf '{"level":"error","msg":"untimed startup failure"}\n' \
  >>"$app_log_dir/aihub-app-production.log"
run_status normal 200 "$all_up" syslog "$app_log_started_at"
[[ "$exit_code" == 0 ]] || fail "untimed app log affected health verdict"
assert_contains "$output" 'production ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=unavailable since=2026-10-21T00:00:00Z'

# HttpExceptionFilter logs every rejected 4xx at level warn, and its context
# name contains "Exception". Only the level field decides whether a line is an
# error, so these warnings must not be counted and a real error still must be.
level_log_started_at='2026-10-22T00:00:00Z'
level_log_started_ms="$(date -u -d "$level_log_started_at" +%s%3N)"
rm -f -- "$app_log_dir"/aihub-app-*.log*
printf '{"level":"warn","time":%s,"context":"HttpExceptionFilter","diagnostic":"Expected string length less or equal to 200"}\n' \
  "$level_log_started_ms" >"$app_log_dir/aihub-app-production.log"
printf '{"level":"error","time":%s,"msg":"a real failure"}\n' \
  "$((level_log_started_ms + 2))" >>"$app_log_dir/aihub-app-production.log"
printf '{"level":"warn","time":%s,"context":"HttpExceptionFilter","diagnostic":"Expected string length less or equal to 200"}\n' \
  "$level_log_started_ms" >"$app_log_dir/aihub-app-sandbox.log"

run_status normal 200 "$all_up" syslog "$level_log_started_at"
[[ "$exit_code" == 0 ]] || fail "level-based syslog status exited $exit_code"
assert_contains "$output" 'production ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=1 since=2026-10-22T00:00:00Z'
assert_contains "$output" 'sandbox    ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=0 since=2026-10-22T00:00:00Z'

timestamped_started_seconds="$(date -u -d "$level_log_started_at" +%s)"
timestamped_started_ms="$(date -u -d "$level_log_started_at" +%s%3N)"
cat >"$rsyslog_config_path" <<'CONFIG'
template(name="AIHUBAppTimestamped" type="list") {
  constant(value="AIHUBSYSLOG:")
  property(name="timegenerated" dateFormat="unixtimestamp")
  constant(value=".")
  property(name="timegenerated" dateFormat="subseconds")
  constant(value="|")
  property(name="msg" droplastlf="on")
  template="AIHUBAppTimestamped"
  template="AIHUBAppTimestamped"
}
CONFIG
touch -d "@$((timestamped_started_seconds - 1))" "$rsyslog_config_path"
rm -f -- "$app_log_dir"/aihub-app-*.log*
printf 'untimed prior-container error\n' >"$app_log_dir/aihub-app-production.log.1"
printf 'AIHUBSYSLOG:%s.000001|ERROR: current failure\n' \
  "$((timestamped_started_seconds + 1))" >"$app_log_dir/aihub-app-production.log"
printf 'AIHUBSYSLOG:%s.000002|{\"level\":\"warn\",\"msg\":\"Exception was handled\"}\n' \
  "$((timestamped_started_seconds + 2))" >>"$app_log_dir/aihub-app-production.log"
printf 'AIHUBSYSLOG:%s.000000|{\"level\":\"error\",\"time\":%s,\"msg\":\"old event\"}\n' \
  "$((timestamped_started_seconds - 1))" "$((timestamped_started_ms - 1))" \
  >>"$app_log_dir/aihub-app-production.log"
printf 'AIHUBSYSLOG:%s.000000|sandbox started\n' "$((timestamped_started_seconds - 1))" \
  >"$app_log_dir/aihub-app-sandbox.log"
run_status normal 200 "$all_up" syslog "$level_log_started_at"
[[ "$exit_code" == 0 ]] || fail "timestamped syslog status exited $exit_code"
assert_contains "$output" 'errors=1 since=2026-10-22T00:00:00Z'
assert_contains "$output" 'sandbox    ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=0 since=2026-10-22T00:00:00Z'

printf 'AIHUBSYSLOG:%s|prior-container marker\n' \
  "$((timestamped_started_seconds - 1))" >"$app_log_dir/aihub-app-production.log.1"
printf 'AIHUBSYSLOG:%s.000001|ERROR: boundary failure\n' \
  "$timestamped_started_seconds" >"$app_log_dir/aihub-app-production.log"
run_status normal 200 "$all_up" syslog "$level_log_started_at"
[[ "$exit_code" == 0 ]] || fail "ambiguous timestamped syslog status exited $exit_code"
assert_contains "$output" 'errors=1 since=2026-10-22T00:00:00Z'

printf 'AIHUBSYSLOG:%s.000000|ERROR: same-microsecond boundary\n' \
  "$timestamped_started_seconds" >"$app_log_dir/aihub-app-production.log"
run_status normal 200 "$all_up" syslog "$level_log_started_at"
[[ "$exit_code" == 0 ]] || fail "same-microsecond syslog status exited $exit_code"
assert_contains "$output" 'errors=unavailable since=2026-10-22T00:00:00Z'

printf 'AIHUBSYSLOG:%s|ERROR: legacy same-second boundary\n' \
  "$timestamped_started_seconds" >"$app_log_dir/aihub-app-production.log"
run_status normal 200 "$all_up" syslog "$level_log_started_at"
[[ "$exit_code" == 0 ]] || fail "legacy same-second syslog status exited $exit_code"
assert_contains "$output" 'errors=unavailable since=2026-10-22T00:00:00Z'

precise_started_at='2026-10-22T00:00:00.500000000Z'
touch -d "@${timestamped_started_seconds}.250000000" "$rsyslog_config_path"
printf 'AIHUBSYSLOG:%s|prior-container marker\n' \
  "$((timestamped_started_seconds - 1))" >"$app_log_dir/aihub-app-production.log.1"
printf 'untimed prior-container error\n' >>"$app_log_dir/aihub-app-production.log.1"
printf 'AIHUBSYSLOG:%s.500001|ERROR: current microsecond failure\n' \
  "$timestamped_started_seconds" >"$app_log_dir/aihub-app-production.log"
run_status normal 200 "$all_up" syslog "$precise_started_at"
[[ "$exit_code" == 0 ]] || fail "same-second config cutover status exited $exit_code"
assert_contains "$output" 'errors=1 since=2026-10-22T00:00:00.500000000Z'

printf 'AIHUBSYSLOG:invalid|ERROR: malformed timestamp\n' \
  >"$app_log_dir/aihub-app-production.log"
touch -d "@$((timestamped_started_seconds - 1))" "$rsyslog_config_path"
run_status normal 200 "$all_up" syslog "$level_log_started_at"
[[ "$exit_code" == 0 ]] || fail "malformed timestamped syslog status exited $exit_code"
assert_contains "$output" 'errors=unavailable since=2026-10-22T00:00:00Z'

touch -d "@$((timestamped_started_seconds + 1))" "$rsyslog_config_path"
printf '{\"level\":\"error\",\"msg\":\"unattributable failure\"}\n' \
  >"$app_log_dir/aihub-app-production.log"
run_status normal 200 "$all_up" syslog "$level_log_started_at"
[[ "$exit_code" == 0 ]] || fail "pre-cutover untimed syslog status exited $exit_code"
assert_contains "$output" 'errors=unavailable since=2026-10-22T00:00:00Z'

FAKE_DOCKER_LOG_LINES="$(printf '%s\n%s\n%s' \
  '{"level":"warn","context":"HttpExceptionFilter","diagnostic":"Expected string length less or equal to 200"}' \
  '{"level":"error","msg":"a real failure"}' \
  '{"level":"warn","context":"HttpExceptionFilter","diagnostic":"Expected string length less or equal to 200"}')"
run_status normal 200 "$all_up" json-file
[[ "$exit_code" == 0 ]] || fail "level-based json-file status exited $exit_code"
assert_contains "$output" 'production ok   revision=0123456 state=running health=healthy health_probe=200 readiness_probe=200'
assert_contains "$output" 'errors=1 since='
FAKE_DOCKER_LOG_LINES=''

run_status normal 200 '{"status":"ok"}'
[[ "$exit_code" == 1 ]] || fail "readiness response without dependencies exited $exit_code"
assert_contains "$output" 'readiness_probe=200 readiness_dependencies=unavailable'

run_status normal 200 "$missing_runtime"
[[ "$exit_code" == 1 ]] || fail "readiness response without runtime Postgres exited $exit_code"
assert_contains "$output" 'readiness_probe=200 readiness_dependencies=unavailable'

run_status normal 200 "$missing_redis"
[[ "$exit_code" == 1 ]] || fail "readiness response without Redis exited $exit_code"
assert_contains "$output" 'readiness_probe=200 readiness_dependencies=unavailable'

printf 'status readiness spec: readiness and managed syslog error counts passed\n'
