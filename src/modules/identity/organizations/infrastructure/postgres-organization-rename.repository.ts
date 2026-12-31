import { AppError } from '@/common/errors/app-error';
import type { OrganizationAuditDraft } from '@/modules/identity/audit/public/organization-audit-event';
import { organizationSuspensionClosesSurface } from '@/modules/identity/membership/public/organization-admission';
import type {
  OrganizationRenameRecordPort,
  RenameOrganizationRecordInput,
  RenameOrganizationRecordResult,
} from '@/modules/identity/organizations/application/organization-rename-record.port';

import { isRecord } from '@/common/is-record';
import {
  identityStoreUnavailable,
  invalidIdentityData,
  membershipRoleValue,
  membershipStatusValue,
  organizationStatusValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
  recordOrganizationAuditDenial,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

// Organization first, then membership: the order every membership mutation
// takes, so a rename and a concurrent owner transfer queue rather than deadlock.
const LOCK_ORGANIZATION_SQL = `
  SELECT id, name, status
  FROM organizations
  WHERE id = $1
  FOR UPDATE
`;

const LOCK_CALLER_MEMBERSHIP_SQL = `
  SELECT role, status
  FROM organization_members
  WHERE organization_id = $1
    AND user_account_id = $2
  FOR UPDATE
`;

/**
 * Authority is decided here, under the locks, rather than before the
 * transaction: an owner demoted by a transfer that commits first must find
 * themselves an admin when this one proceeds (ADR-0043).
 */
export class PostgresOrganizationRenameRepository
  implements OrganizationRenameRecordPort
{
  constructor(private readonly client: IdentityRepositoryClient) {}

  async renameOrganization(
    input: RenameOrganizationRecordInput,
  ): Promise<RenameOrganizationRecordResult> {
    const stamp = auditStamp(input, input.userId, input.context.receivedAt);
    let refused: OrganizationAuditDraft | undefined;

    try {
      const result = await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) => {
          const organizationRows = await identityRows(
            transaction,
            LOCK_ORGANIZATION_SQL,
            [input.organizationId],
            {
              id: 'pg/text@1',
              name: 'pg/text@1',
              status: 'pg/text@1',
            },
          );
          const organization = organizationRows[0];
          if (!isRecord(organization)) {
            return { kind: 'forbidden' as const };
          }
          const currentName = stringValue(organization, 'name');
          const status = organizationStatusValue(organization, 'status');
          if (currentName === undefined || status === undefined) {
            throw invalidIdentityData();
          }

          const membershipRows = await identityRows(
            transaction,
            LOCK_CALLER_MEMBERSHIP_SQL,
            [input.organizationId, input.userId],
            {
              role: 'pg/text@1',
              status: 'pg/text@1',
            },
          );
          const membership = membershipRows[0];
          if (!isRecord(membership)) {
            return { kind: 'forbidden' as const };
          }
          const role = membershipRoleValue(membership, 'role');
          const membershipStatus = membershipStatusValue(membership, 'status');
          if (role === undefined || membershipStatus === undefined) {
            throw invalidIdentityData();
          }

          // Neither refusal is recorded: a disabled caller no longer belongs,
          // and suspension closes the surface for every role alike.
          if (
            membershipStatus !== 'active' ||
            organizationSuspensionClosesSurface(status)
          ) {
            return { kind: 'forbidden' as const };
          }
          if (role !== 'owner') {
            refused = {
              action: 'organization.renamed',
              organizationId: input.organizationId,
              name: currentName,
              denial: 'insufficient_authority',
            };
            return { kind: 'forbidden' as const };
          }

          // A repeat of the current name is a delivery, not an act.
          if (currentName === input.name) {
            return {
              kind: 'unchanged' as const,
              organizationId: input.organizationId,
              name: currentName,
            };
          }

          await transaction.orm.public.Organization.where({
            id: input.organizationId,
          }).updateFirst({ name: input.name });
          await recordOrganizationAuditEvent(transaction, stamp, {
            action: 'organization.renamed',
            organizationId: input.organizationId,
            name: input.name,
            previousName: currentName,
          });

          return {
            kind: 'renamed' as const,
            organizationId: input.organizationId,
            name: input.name,
          };
        },
      );

      if (refused !== undefined) {
        await recordOrganizationAuditDenial(this.client, stamp, refused);
      }
      return result;
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw identityStoreUnavailable(error);
    }
  }
}
