#!/usr/bin/env bash
# Sends one SSH config's connections through the Cloudflare Tunnel, once a test
# connection proves it works (#2533). The hosting provider blocks some runner
# addresses, so a direct connection cannot be relied on.
#
# This never fails the job. On any problem the config is left as it was, so SSH
# stays direct and the caller's own retries and diagnostics apply. Output names
# neither the tunnel hostname nor the token.
set -uo pipefail

ssh_config="${1:?SSH config path is required}"
host_alias="${2:?SSH host alias is required}"
dir="$(dirname -- "$ssh_config")"

direct() {
  printf 'SSH route: direct (%s).\n' "$1"
  exit 0
}

for name in TUNNEL_SERVICE_HOSTNAME TUNNEL_SERVICE_TOKEN_ID TUNNEL_SERVICE_TOKEN_SECRET; do
  [[ -n "${!name:-}" ]] || direct 'the tunnel is not configured'
done

# Keep the version equal to ops/tunnel/cloudflared.compose.yml.
version=2026.12.2
checksum=758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2
cloudflared="$dir/cloudflared"
curl --fail --silent --show-error --location --retry 2 --retry-all-errors --max-time 60 \
  --output "$cloudflared" \
  "https://github.com/cloudflare/cloudflared/releases/download/$version/cloudflared-linux-amd64" ||
  direct 'cloudflared could not be downloaded'
printf '%s  %s\n' "$checksum" "$cloudflared" | sha256sum --check --quiet ||
  direct 'cloudflared does not match its checksum'
chmod 700 "$cloudflared" || direct 'cloudflared could not be prepared'

# Later steps reconnect with the same config but without these variables, so the
# wrapper carries them. It sits beside the SSH key with the same protection.
proxy="$dir/tunnel-proxy"
(
  umask 077
  {
    printf '#!/usr/bin/env bash\n'
    for name in TUNNEL_SERVICE_HOSTNAME TUNNEL_SERVICE_TOKEN_ID TUNNEL_SERVICE_TOKEN_SECRET; do
      printf 'export %s=%q\n' "$name" "${!name}"
    done
    printf 'exec %q access ssh\n' "$cloudflared"
  } >"$proxy" && chmod 700 "$proxy"
) || direct 'the tunnel wrapper could not be written'

for _ in 1 2; do
  if ssh -F "$ssh_config" -o "ProxyCommand=$proxy" -o ControlMaster=no -o ControlPath=none \
    "$host_alias" true </dev/null 2>/dev/null; then
    # The alias is the config's only and last Host block, so this joins it.
    printf '  ProxyCommand %s\n' "$proxy" >>"$ssh_config" ||
      direct 'the SSH config could not be updated'
    printf 'SSH route: tunnel.\n'
    exit 0
  fi
done
direct 'the tunnel did not connect'
