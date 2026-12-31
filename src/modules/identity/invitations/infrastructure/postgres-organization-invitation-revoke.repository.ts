import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { OrganizationAuditDraft } from '@/modules/identity/audit/public/organization-audit-event';
import type {
  OrganizationInvitationRevocationRecordPort,
  RevokeOrganizationInvitationInput,
  RevokeOrganizationInvitationResult,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import {
  INVITATION_REVOCATION_FORBIDDEN_MESSAGE,
  mayRevokeOrganizationInvitation,
} from '@/modules/identity/invitations/application/organization-invitation.revocation-policy';
import {
  forbidden,
  organizationSuspensionClosesSurface,
} from '@/modules/identity/membership/public/organization-admission';
import { isOrganizationContextAllowed } from '@/modules/identity/shared/application/organization-context-policy';
import {
  dateValue,
  identityStoreUnavailable,
  invalidIdentityData,
  membershipRoleValue,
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
import { invalidInvitationInput } from './organization-invitation-input';
import {
  LOCK_MEMBERSHIP_AUTHORITY_SQL,
  membershipAuthority,
} from './organization-invitation-membership-authority';
import { lockInvitationRecipient } from './postgres-invitation-erasure';

const LOCK_ORGANIZATION_FOR_REVOKE_SQL = `
  SELECT id, status
  FROM organizations
  WHERE id = $1
  FOR UPDATE
`;

const LOCK_INVITATION_FOR_REVOKE_SQL = `
  SELECT id, organization_id, email, role, consumed_at, expires_at
  FROM organization_invitations
  WHERE id = $1
    AND organization_id = $2
  FOR UPDATE
`;

/** Closes an open invitation and records who closed it, or who was refused. */
export class PostgresOrganizationInvitationRevokeRepository
  implements OrganizationInvitationRevocationRecordPort
{
  constructor(private readonly client: IdentityRepositoryClient) {}

  async revokeInvitation(
    input: RevokeOrganizationInvitationInput,
  ): Promise<RevokeOrganizationInvitationResult> {
    if (
      input.context.userId !== input.actorUserId ||
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.actorUserId.trim().length === 0 ||
      input.organizationId.trim().length === 0 ||
      input.invitationId.trim().length === 0 ||
      !(input.now instanceof Date) ||
      Number.isNaN(input.now.getTime())
    ) {
      throw invalidInvitationInput();
    }

    const stamp = auditStamp(input, input.actorUserId, input.now);
    let refused:
      | (Extract<OrganizationAuditDraft, { action: 'invitation.revoked' }> & {
          email: string;
        })
      | undefined;

    try {
      return await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) => {
          const organizationRows = await identityRows(
            transaction,
            LOCK_ORGANIZATION_FOR_REVOKE_SQL,
            [input.organizationId],
            { id: 'pg/text@1', status: 'pg/text@1' },
          );
          const organization = organizationRows[0];
          if (!isRecord(organization)) {
            return { kind: 'not_found' };
          }

          const organizationId = stringValue(organization, 'id');
          const organizationStatus = organizationStatusValue(
            organization,
            'status',
          );
          if (
            organizationId !== input.organizationId ||
            organizationStatus === undefined
          ) {
            throw invalidIdentityData();
          }
          if (organizationSuspensionClosesSurface(organizationStatus)) {
            return { kind: 'organization_suspended' };
          }

          const invitationRows = await identityRows(
            transaction,
            LOCK_INVITATION_FOR_REVOKE_SQL,
            [input.invitationId, input.organizationId],
            {
              id: 'pg/text@1',
              organization_id: 'pg/text@1',
              email: 'pg/text@1',
              role: 'pg/text@1',
              consumed_at: { codecId: 'pg/timestamptz-date@1', nullable: true },
              expires_at: 'pg/timestamptz-date@1',
            },
          );
          const invitation = invitationRows[0];
          if (!isRecord(invitation)) {
            return { kind: 'not_found' };
          }

          const invitationId = stringValue(invitation, 'id');
          const invitationOrganizationId = stringValue(
            invitation,
            'organization_id',
          );
          const email = stringValue(invitation, 'email');
          const role = membershipRoleValue(invitation, 'role');
          const expiresAt = dateValue(invitation, 'expires_at');
          const consumedAt =
            invitation['consumed_at'] === null
              ? null
              : dateValue(invitation, 'consumed_at');
          if (
            invitationId === undefined ||
            invitationOrganizationId !== input.organizationId ||
            email === undefined ||
            role === undefined ||
            expiresAt == null ||
            (invitation['consumed_at'] !== null && consumedAt === undefined)
          ) {
            throw invalidIdentityData();
          }

          // ADR-0188 (decision 2): the caller's role is re-read under the
          // Organization lock rather than trusting the role captured before the
          // transaction, so a disable or demotion that committed while this
          // request waited cannot close an invitation it no longer has authority
          // over.
          const callerRows = await identityRows(
            transaction,
            LOCK_MEMBERSHIP_AUTHORITY_SQL,
            [input.organizationId, input.actorUserId],
            { role: 'pg/text@1', membership_status: 'pg/text@1' },
          );
          const caller = membershipAuthority(callerRows[0]);

          const callerAdmitted =
            caller?.status === 'active' &&
            mayRevokeOrganizationInvitation({
              actorRole: caller.role,
              invitedRole: role,
            });

          if (!callerAdmitted) {
            // A caller who no longer actively belongs is refused without a
            // denial record; an active caller whose role lacks authority earns
            // the recorded denial, as before.
            if (caller?.status === 'active') {
              refused = {
                action: 'invitation.revoked',
                invitationId,
                email,
                role,
                denial: 'insufficient_authority',
              };
            }
            throw forbidden(INVITATION_REVOCATION_FORBIDDEN_MESSAGE);
          }

          if (
            consumedAt !== null ||
            expiresAt.getTime() <= input.now.getTime()
          ) {
            return { kind: 'closed' };
          }

          const updated =
            await transaction.orm.public.OrganizationInvitation.where(
              (f, { fns }) =>
                fns.and(
                  f.id.eq(input.invitationId),
                  f.organizationId.eq(input.organizationId),
                  f.consumedAt.eq(null),
                  f.expiresAt.gt(input.now),
                ),
            ).updateAndCount({ consumedAt: input.now });
          if (updated === 0) {
            return { kind: 'closed' };
          }

          await recordOrganizationAuditEvent(transaction, stamp, {
            action: 'invitation.revoked',
            invitationId,
            email,
            role,
          });

          return { kind: 'closed' };
        },
      );
    } catch (error) {
      const denial = refused;
      if (denial !== undefined) {
        await recordOrganizationAuditDenial(
          this.client,
          stamp,
          denial,
          async (transaction) => {
            await lockInvitationRecipient(transaction, denial.email);
            const invitation =
              await transaction.orm.public.OrganizationInvitation.where({
                id: denial.invitationId,
                organizationId: input.organizationId,
              })
                .select('id')
                .first();
            return invitation === null ? { ...denial, email: null } : denial;
          },
        );
      }
      if (error instanceof AppError) {
        throw error;
      }
      throw identityStoreUnavailable(error);
    }
  }
}
