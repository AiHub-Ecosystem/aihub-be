import type { OrganizationManagerWriteAuthorityPort } from '@/modules/identity/membership/application/organization-manager-write-authority.port';
import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

type IdentityTransaction = Parameters<typeof identityRows>[0];

export class PostgresOrganizationManagerWriteAuthority
  implements OrganizationManagerWriteAuthorityPort
{
  async isActiveManager(
    transaction: unknown,
    organizationId: string,
    userId: string,
  ): Promise<boolean> {
    const rows = await identityRows(
      transaction as IdentityTransaction,
      `SELECT role, status FROM organization_members WHERE organization_id = $1 AND user_account_id = $2`,
      [organizationId, userId],
      { role: 'pg/text@1', status: 'pg/text@1' },
    );
    const membership = rows.at(0);
    if (membership === undefined) return false;
    return (
      membership['status'] === 'active' &&
      (membership['role'] === 'owner' || membership['role'] === 'admin')
    );
  }
}
