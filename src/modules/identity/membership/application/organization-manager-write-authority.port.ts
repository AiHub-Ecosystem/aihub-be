export interface OrganizationManagerWriteAuthorityPort {
  /** The caller holds the Organization row lock that serializes role changes. */
  isActiveManager(
    transaction: unknown,
    organizationId: string,
    userId: string,
  ): Promise<boolean>;
}

export const ORGANIZATION_MANAGER_WRITE_AUTHORITY = Symbol(
  'ORGANIZATION_MANAGER_WRITE_AUTHORITY',
);
