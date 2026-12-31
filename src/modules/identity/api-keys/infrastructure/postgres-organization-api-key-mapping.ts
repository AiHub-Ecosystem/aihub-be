import { isRecord } from '@/common/is-record';
import type { OrganizationApiKeyRecord } from '@/modules/identity/api-keys/application/organization-api-key.port';
import {
  dateValue,
  stringArrayValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  PRISMA_SQL,
  type RawRowCodecs,
} from '@/modules/persistence/persistence.module';

import { handlingAttributionValue } from '@/modules/identity/shared/infrastructure/organization-api-key-attribution';

export interface ApiKeyRotationLookupRow {
  readonly id: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly status: string;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
  readonly createdAt: Date;
  readonly userAccounts: { readonly username: string } | null;
  readonly userAccountsUserAccounts: { readonly username: string } | null;
}

export function lockApiKeyRowCodecs(): RawRowCodecs {
  const apiKey = PRISMA_SQL.public.api_keys.columns;
  const userAccount = PRISMA_SQL.public.user_accounts.columns;
  return {
    key_hash_hex: 'pg/text@1',
    name: apiKey.name,
    key_prefix: apiKey.key_prefix,
    scopes: apiKey.scopes,
    allowed_environments: apiKey.allowed_environments,
    status: apiKey.status,
    trial_user_id: apiKey.trial_user_id,
    expires_at: apiKey.expires_at,
    createdByUserId: apiKey.created_by,
    createdByUsername: userAccount.username,
    lastRotatedByUsername: userAccount.username,
  };
}

export function lockApiKeyForRevokeRowCodecs(): RawRowCodecs {
  const apiKey = PRISMA_SQL.public.api_keys.columns;
  const userAccount = PRISMA_SQL.public.user_accounts.columns;
  return {
    key_hash_hex: 'pg/text@1',
    id: apiKey.id,
    name: apiKey.name,
    keyPrefix: apiKey.key_prefix,
    scopes: apiKey.scopes,
    allowedEnvironments: apiKey.allowed_environments,
    status: apiKey.status,
    expiresAt: apiKey.expires_at,
    lastUsedAt: apiKey.last_used_at,
    createdAt: apiKey.created_at,
    createdByUserId: apiKey.created_by,
    createdByUsername: userAccount.username,
    lastRotatedByUsername: userAccount.username,
  };
}

function extractHandlingUsername(
  value: Record<string, unknown>,
  flatKey: 'createdByUsername' | 'lastRotatedByUsername',
  nestedKey: 'createdByAccount' | 'lastRotatedByAccount',
): string | null | undefined {
  if (flatKey in value) {
    return handlingAttributionValue(value, flatKey);
  }
  const account = value[nestedKey];
  if (account === null || account === undefined) {
    return null;
  }
  if (isRecord(account)) {
    return handlingAttributionValue(account, 'username');
  }
  return undefined;
}

export function mapListRow(
  value: unknown,
): OrganizationApiKeyRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const apiKeyId = stringValue(value, 'id');
  const name = stringValue(value, 'name');
  const keyPrefix = stringValue(value, 'keyPrefix');
  const scopes = stringArrayValue(value, 'scopes');
  const allowedEnvironments = stringArrayValue(value, 'allowedEnvironments');
  const expiresAt = dateValue(value, 'expiresAt');
  const lastUsedAt = dateValue(value, 'lastUsedAt');
  const createdAt = dateValue(value, 'createdAt');
  const createdByUsername = extractHandlingUsername(
    value,
    'createdByUsername',
    'createdByAccount',
  );
  const lastRotatedByUsername = extractHandlingUsername(
    value,
    'lastRotatedByUsername',
    'lastRotatedByAccount',
  );

  // Mapped from the row rather than hardcoded to the value the query happens
  // to select: the filter belongs in one place, and a mapper that contradicts
  // a widened query would fail the request instead of reporting the row.
  const status =
    value['status'] === 'active' || value['status'] === 'revoked'
      ? value['status']
      : undefined;

  if (
    apiKeyId === undefined ||
    name === undefined ||
    keyPrefix === undefined ||
    scopes === undefined ||
    allowedEnvironments === undefined ||
    status === undefined ||
    expiresAt === undefined ||
    lastUsedAt === undefined ||
    createdAt === undefined ||
    createdAt === null ||
    createdByUsername === undefined ||
    lastRotatedByUsername === undefined
  ) {
    return undefined;
  }

  return {
    apiKeyId,
    name,
    keyPrefix,
    scopes,
    allowedEnvironments,
    status,
    expiresAt: expiresAt ?? null,
    lastUsedAt,
    createdAt,
    createdByUsername,
    lastRotatedByUsername,
  };
}
