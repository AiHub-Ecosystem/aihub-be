#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../../../.."
source test/ops/blue-green/blue-green-spec-helpers.sh
mkdir -p temp
test_root="$(mktemp -d "$PWD/temp/route-command.XXXXXX")"
trap 'rm -rf -- "$test_root"; rmdir temp 2>/dev/null || true' EXIT

if command -v flock >/dev/null; then
  acquire_deploy_lock "$test_root/lock" || fail 'initial lock'
  bash -c 'source scripts/ops/blue-green/route-withdrawal.sh; acquire_deploy_lock "$1"' bash "$test_root/lock" || fail 'inherited lock'
  bash -c 'exec 8>&-; source scripts/ops/blue-green/route-withdrawal.sh; ! acquire_deploy_lock "$1"' bash "$test_root/lock" || fail 'independent lock contender did not skip'
  exec 8>&-
  printf 'PASS real nonblocking deploy lock and inherited descriptor\n'
else
  printf 'SKIP real lock proof: flock is not installed (run this suite on Linux)\n'
fi

app="$test_root/app"
export APP_DIR="$app" AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics"
mkdir -p "$app/scripts/ops/blue-green" "$app/scripts/ops/host-jobs" "$app/ops/nginx" "$app/ops/logs" "$test_root/bin" "$test_root/staging"
cp scripts/ops/blue-green/*.sh "$app/scripts/ops/blue-green/"
cp scripts/ops/host-jobs/restore-fence-guard.sh "$app/scripts/ops/host-jobs/"
cp ops/nginx/aihub-api.conf ops/nginx/00-aihub-log-format.conf ops/nginx/aihub-access-logrotate "$app/ops/nginx/"
cp ops/logs/30-aihub-app-logs.conf ops/logs/aihub-app-logrotate "$app/ops/logs/"
cp ops/nginx/aihub-api.conf "$test_root/api.conf"
sed -e "s|^readonly API_CONFIG=.*|readonly API_CONFIG='$test_root/api.conf'|" \
  -e "s|^readonly SANDBOX_CONFIG=.*|readonly SANDBOX_CONFIG='$test_root/no-sandbox.conf'|" \
  -e "s|^readonly NGINX_STAGING=.*|readonly NGINX_STAGING='$test_root/staging'|" \
  -e "s|^readonly NGINX_HELPER=.*|readonly NGINX_HELPER='$test_root/helper'|" \
  scripts/ops/blue-green/blue-green-host.sh >"$app/scripts/ops/blue-green/blue-green-host.sh"
printf 'AIHUB_PRODUCTION_HOST=production.test\nAIHUB_SANDBOX_ENABLED=false\n' >"$app/.env.production"
cat >"$test_root/helper" <<'HELPER'
#!/usr/bin/env bash
cp "$FIXTURE/staging/aihub-api.conf" "$FIXTURE/api.conf"
printf 'AIHUB_HOST_CONFIG_VERSION=4\n'
HELPER
cat >"$test_root/bin/sudo" <<'SUDO'
#!/usr/bin/env bash
shift
if [[ "$1" == docker ]]; then
  if [[ "$*" == *'ps --all --quiet'* ]]; then printf 'active-container\n'; fi
  exit 0
fi
exec "$@"
SUDO
cat >"$test_root/bin/curl" <<'CURL'
#!/usr/bin/env bash
if [[ -e "$APP_DIR/.aihub-deploy-state/route-withdrawn-production" ]]; then
  printf 'HTTP/2 503\r\nRetry-After: 120\r\nX-AIHUB-Route-Withdrawn: true\r\n\r\n{"error":{"code":"AI_SERVICE_UNAVAILABLE","retryable":true}}'
else
  printf '200\t0.001'
fi
CURL
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >"$FIXTURE/lock-options"\n' >"$test_root/bin/flock"
chmod 755 "$test_root/helper" "$test_root/bin/"*
export PATH="$test_root/bin:$PATH" FIXTURE="$test_root"
unset AIHUB_IMAGE AIHUB_REVISION AIHUB_RATE_FORMAT_MAINTENANCE
export -n APP_DIR
readonly APP_DIR
# While the restore fence holds, the host script refuses before any state (#2436).
: >"$app/.aihub-restore-fence"
if env APP_DIR="$app" bash "$app/scripts/ops/blue-green/blue-green-host.sh" status \
  >"$test_root/fence.out" 2>&1; then
  fail 'blue-green host ran while the restore fence held'
fi
assert_contains "$test_root/fence.out" 'restore fence' 'blue-green fence refusal'
[[ ! -e "$app/.aihub-deploy-state" ]] || fail 'blue-green host created state while fenced'
rm "$app/.aihub-restore-fence"

route_command withdraw production
assert_contains "$test_root/lock-options" '-w 180 8' 'blue-green waits a bounded time for watchdog routing'
assert_contains "$test_root/api.conf" 'X-AIHUB-Route-Withdrawn true' 'cron withdrawal without deployment env'
route_command restore production
assert_lacks "$test_root/api.conf" 'X-AIHUB-Route-Withdrawn true' 'cron restoration without deployment env'
printf 'PASS real blue-green CLI without deployment environment\n'
