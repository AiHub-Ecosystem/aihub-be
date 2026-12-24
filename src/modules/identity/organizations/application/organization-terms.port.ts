import type {
  OrganizationTermChange,
  OrganizationTermsRequest,
} from '@/modules/identity/organizations/domain/organization-terms';

export interface SetOrganizationTermsInput {
  readonly organizationId: string;
  readonly actorUsername: string;
  readonly terms: OrganizationTermsRequest;
  readonly requestId: string;
  readonly occurredAt: Date;
}

export type SetOrganizationTermsResult =
  | {
      readonly kind: 'changed';
      readonly changes: readonly OrganizationTermChange[];
      readonly keyHashes: readonly string[];
    }
  | { readonly kind: 'unchanged'; readonly keyHashes: readonly string[] }
  | { readonly kind: 'organization_not_found' }
  | { readonly kind: 'actor_invalid' };

export interface OrganizationTermsPort {
  setTerms(
    input: SetOrganizationTermsInput,
  ): Promise<SetOrganizationTermsResult>;
  close(): Promise<void>;
}
