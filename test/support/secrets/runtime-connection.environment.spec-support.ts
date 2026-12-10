export const productionCacheKey = Buffer.alloc(32, 1).toString('base64url');
export const sandboxCacheKey = Buffer.alloc(32, 2).toString('base64url');

/** What the Production Vault agent renders (ADR-0244): Sandbox fields are null. */
export function productionRealm(): Record<string, Record<string, unknown>> {
  return {
    database: {
      url: 'postgresql://production',
      sandbox_url: null,
      sandbox_control_plane_read_url: null,
      email_send_budget_url: 'postgresql://shared-email-budget',
      pooler_url: 'postgresql://app@pooler/aihub',
      sandbox_pooler_url: null,
      control_plane_pooler_url: 'postgresql://app@pooler/aihub_control',
      control_plane_read_pooler_url:
        'postgresql://app@pooler/aihub_control_read',
      email_send_budget_pooler_url:
        'postgresql://app@pooler/aihub_email_budget',
    },
    redis: {
      url: 'redis://production/0',
      sandbox_url: null,
      email_send_rate_url: 'redis://shared/2',
      identity_cache_hmac_key: productionCacheKey,
    },
  };
}

export function document(): string {
  return JSON.stringify(productionRealm());
}

/** What the Sandbox Vault agent renders (ADR-0244): Production fields are null. */
export function sandboxRealm(): Record<string, Record<string, unknown>> {
  return {
    database: {
      url: null,
      sandbox_url: 'postgresql://sandbox',
      sandbox_control_plane_read_url: 'postgresql://sandbox-control-read',
      email_send_budget_url: 'postgresql://shared-email-budget',
      pooler_url: null,
      sandbox_pooler_url: null,
    },
    redis: {
      url: null,
      sandbox_url: 'redis://sandbox/1',
      email_send_rate_url: 'redis://shared/2',
      sandbox_identity_cache_hmac_key: sandboxCacheKey,
    },
    'sandbox-assertion': {
      private_key_pem: 'private-key',
      key_id: 'sandbox-key',
    },
  };
}

export function readSandboxRealm(path: string): string {
  if (path === 'email-wal-sandbox.json') {
    return JSON.stringify({
      email_wal_url: null,
      sandbox_email_wal_url: 'postgresql://sandbox-email-wal',
    });
  }
  return JSON.stringify(sandboxRealm());
}

export function readRuntimeSecret(path: string): string {
  if (path === 'email-wal.json') {
    return JSON.stringify({
      email_wal_url: 'postgresql://email-wal',
      sandbox_email_wal_url: null,
    });
  }
  return document();
}
