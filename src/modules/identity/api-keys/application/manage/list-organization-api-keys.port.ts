import type { OrganizationApiKeyView } from '@/modules/identity/api-keys/application/organization-api-key-view';
import type { ListOrganizationApiKeysCommand } from './list-organization-api-keys';

export interface ListOrganizationApiKeysPort {
  list(
    input: ListOrganizationApiKeysCommand,
  ): Promise<readonly OrganizationApiKeyView[]>;
}

export const LIST_ORGANIZATION_API_KEYS = Symbol('LIST_ORGANIZATION_API_KEYS');
