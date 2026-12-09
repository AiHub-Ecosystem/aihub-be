import { isRecord } from '@/common/is-record';
import type { ListOrganizationApiKeysQuery } from '@/contracts/organization/api-key';
import type { OrganizationApiKeyCursorPosition } from '@/modules/identity/api-keys/application/manage/list-organization-api-keys';
import type { ApiKeyListPosition } from '@/modules/identity/api-keys/application/organization-api-key.port';
import { decodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import { parsePageLimit } from '@/modules/identity/shared/presentation/pagination/page-limit';

/** The server mints `createdAt` with `toISOString`, so only that exact form is a position. */
function isMintedTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

export function isApiKeyCursorPosition(
  value: unknown,
): value is OrganizationApiKeyCursorPosition {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    value['id'].length > 0 &&
    isMintedTimestamp(value['createdAt'])
  );
}

export interface OrganizationApiKeyQuery {
  readonly after?: ApiKeyListPosition;
  readonly limit: number;
}

export function parseOrganizationApiKeyQuery(
  query: ListOrganizationApiKeysQuery,
  organizationId: string,
): OrganizationApiKeyQuery {
  const limit = parsePageLimit(query.limit);

  if (query.cursor === undefined) {
    return { limit };
  }

  const position = decodeCursor(
    query.cursor,
    { organizationId },
    isApiKeyCursorPosition,
  );

  return {
    after: { createdAt: new Date(position.createdAt), id: position.id },
    limit,
  };
}
