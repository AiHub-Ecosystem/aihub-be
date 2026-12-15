# Production host

Read this before checking what is live in production, changing nginx, or assessing access to the host.

To check what is live on the production host (commit, health, errors since start), run `ops/status.sh` as `docs/operations/deploy-vps.md` describes under "Checking deployed state".

For nginx changes, read the "Managed nginx configuration" section in `docs/operations/deploy-vps.md` and inspect all of `sudo -l` before assessing access. Passwordless Docker or dockerd access is root-equivalent; verify the allowed commands before saying a root operator is required.

## GitHub organization access (#2064)

Every member of the `AiHub-Ecosystem` organization must enable two-factor authentication, so a stolen password alone cannot reach the branch that deploys Production. It is one organization setting, changed by an organization owner in Organization settings → Authentication security, or with `gh api -X PATCH orgs/AiHub-Ecosystem -F two_factor_requirement_enabled=true` on a token holding `admin:org`.

Confirm it is still on with `gh api orgs/AiHub-Ecosystem --jq .two_factor_requirement_enabled`, which must print `true`. If it prints `false`, the release approval in [ADR-0267](../adr/0267-a-production-release-waits-for-one-named-human-approval-in-github.md) rests on accounts protected only by passwords; ask the owner to re-enable it.
