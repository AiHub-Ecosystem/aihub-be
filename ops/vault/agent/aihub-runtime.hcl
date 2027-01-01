# Deploy this Agent configuration outside the repository's application image.
# Both files are provisioned through the deployment secret channel and must be
# readable only by the Agent service account. The AppRole requires a Secret ID:
# another container on the shared host has the role ID and the NATed gateway
# address but not this file. It has no TTL or use limit, so the Agent can
# re-authenticate whenever it is restarted or its token is revoked.

auto_auth {
  method "approle" {
    mount_path = "auth/approle"
    config = {
      role_id_file_path   = "/run/secrets/vault/role_id"
      secret_id_file_path = "/run/secrets/vault/secret_id"
    }
  }
}

# Keep this unauthenticated metrics-only listener inside the container.
listener "tcp" {
  address     = "127.0.0.1:8220"
  tls_disable = true
  role        = "metrics_only"
}

telemetry {
  disable_hostname          = true
  prometheus_retention_time = "1m"
}

template {
  source      = "/etc/aihub/vault/runtime-secrets.json.ctmpl"
  destination = "/run/secrets/aihub/runtime-secrets.json"
  perms       = "0600"
}

template {
  source      = "/etc/aihub/vault/writing-practice-preview-token.ctmpl"
  destination = "/run/secrets/aihub/writing-practice-preview-token"
  perms       = "0600"
}

# CD overwrites this HCL in place without recreating the Agent, so a new
# source file would be missing from the mounts of an Agent that only restarts.
template {
  contents    = <<-EOH
    {{- $environment := env "AIHUB_VAULT_ENVIRONMENT" -}}
    {{- with secret (printf "secret/data/aihub/%s/ai-writing" $environment) -}}
      {{- with .Data.data.privacy_erasure_token -}}
        {{- . -}}
      {{- end -}}
    {{- end -}}
  EOH
  destination = "/run/secrets/aihub/writing-privacy-erasure-token"
  perms       = "0600"
}

template {
  contents    = <<-EOH
    {{- $environment := env "AIHUB_VAULT_ENVIRONMENT" -}}
    {{- with secret (printf "secret/data/aihub/%s/ai-speaking" $environment) -}}
      {{- with .Data.data.privacy_erasure_token -}}
        {{- . -}}
      {{- end -}}
    {{- end -}}
  EOH
  destination = "/run/secrets/aihub/speaking-privacy-erasure-token"
  perms       = "0600"
}

template {
  source      = "/etc/aihub/vault/auth-mfa-secrets.json.ctmpl"
  destination = "/run/secrets/aihub/auth-mfa-secrets.json"
  perms       = "0600"
}

template {
  source      = "/etc/aihub/vault/connection-secrets.json.ctmpl"
  destination = "/run/secrets/aihub/connection-secrets.json"
  perms       = "0600"
}

template {
  source      = "/etc/aihub/vault/email-wal-secrets.json.ctmpl"
  destination = "/run/secrets/aihub/email-wal-secrets.json"
  perms       = "0600"
}

# Owner (migration) URL only, into its own directory (ADR-0246): the runtime
# realm never renders it and migrate mounts only this directory.
template {
  source      = "/etc/aihub/vault/database-migration.json.ctmpl"
  destination = "/run/secrets/aihub-migration/database-migration.json"
  perms       = "0600"
}
