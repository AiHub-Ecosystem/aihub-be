import type {
  ListOrganizationApiKeysCommand,
  OrganizationApiKeyPage,
} from '@/modules/identity/api-keys/application/manage/list-organization-api-keys';

export interface ListOrganizationApiKeysPort {
  list(input: ListOrganizationApiKeysCommand): Promise<OrganizationApiKeyPage>;
}

export const LIST_ORGANIZATION_API_KEYS = Symbol('LIST_ORGANIZATION_API_KEYS');
