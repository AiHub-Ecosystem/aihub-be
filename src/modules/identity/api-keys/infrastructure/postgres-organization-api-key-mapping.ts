import { isRecord } from '@/common/is-record';
import type { OrganizationApiKeyRecord } from '@/modules/identity/api-keys/application/organization-api-key.port';
import {
  dateValue,
  stringArrayValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';

import { handlingAttributionValue } from '@/modules/identity/shared/infrastructure/organization-api-key-attribution';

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
