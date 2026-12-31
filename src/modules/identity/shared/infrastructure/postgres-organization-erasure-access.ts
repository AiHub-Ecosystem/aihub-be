import type { OrganizationManagerWriteAuthorityPort } from '@/modules/identity/membership/application/organization-manager-write-authority.port';
import type { OrganizationAuditRecorderPort } from '@/modules/identity/shared/application/organization-audit-recorder.port';
import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import type { PrismaTransactionClient } from '@/modules/persistence/persistence.module';
import type { OrganizationErasureAccess } from '@/modules/privacy/application/end-user-erasure-requests.port';

export class PostgresOrganizationErasureAccess
  implements OrganizationErasureAccess
{
  constructor(
    private readonly auditRecorder: OrganizationAuditRecorderPort,
    private readonly managerAuthority: OrganizationManagerWriteAuthorityPort,
  ) {}

  async authorizeActiveManager(
    transaction: unknown,
    organizationId: string,
    actorUserId: string,
  ): Promise<boolean> {
    const rows = await identityRows(
      transaction as PrismaTransactionClient,
      'SELECT id, status FROM organizations WHERE id = $1 FOR UPDATE',
      [organizationId],
      { id: 'pg/text@1', status: 'pg/text@1' },
    );
    const organization = rows[0];
    if (organization?.['status'] !== 'active') return false;
    return this.managerAuthority.isActiveManager(
      transaction,
      organizationId,
      actorUserId,
    );
  }

  async recordStartedAudit(
    transaction: unknown,
    input: {
      readonly organizationId: string;
      readonly actorUserId: string;
      readonly operationId: string;
      readonly requestId: string;
      readonly occurredAt: Date;
    },
  ): Promise<void> {
    const stamp = this.auditRecorder.stamp(
      {
        context: { requestId: input.requestId },
        organizationId: input.organizationId,
      },
      input.actorUserId,
      input.occurredAt,
      'authenticated_user',
    );
    await this.auditRecorder.record(transaction, stamp, {
      action: 'organization.end_user_erasure_started',
      organizationId: input.organizationId,
      operationId: input.operationId,
    });
  }
}
