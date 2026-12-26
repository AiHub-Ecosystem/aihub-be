#!/usr/bin/env bash
# Prints the request ID of one public `/docs` response for CD's caller-IP check.
#
# The hosting provider blocks some runner addresses (#2533), and the tunnel
# carries SSH only. When the runner gets no valid answer, the host requests the
# same public hostname instead. Both need the same 401 and request ID, so the
# host cannot pass a release that answers wrongly. Output never names the host.
set -uo pipefail

ssh_config="${1:?SSH config path is required}"
host_alias="${2:?SSH host alias is required}"
public_host="${3:?public hostname is required}"
probe="$(dirname -- "${BASH_SOURCE[0]}")/../../ops/monitoring/probe-public-edge.cjs"

if request_id="$(node "$probe" request-id "$public_host")"; then
  printf '%s\n' "$request_id"
  exit 0
fi
printf 'The runner got no valid public response; asking from the host.\n' >&2

url="$(printf '%q' "https://$public_host/docs")"
response="$(timeout 20s ssh -F "$ssh_config" "$host_alias" \
  "curl --silent --max-time 5 --output /dev/null --write-out '%{http_code} %header{x-request-id}' $url" \
  </dev/null 2>/dev/null)"
if [[ "$response" =~ ^401\ (req_[0-9A-Z]{26})$ ]]; then
  printf '%s\n' "${BASH_REMATCH[1]}"
  exit 0
fi
printf 'The host got no valid public response either.\n' >&2
exit 1
