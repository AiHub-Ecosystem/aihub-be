import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { createEmailDeliveryTransaction } from '@/modules/auth/public/email-outbox';
import { mayGrantInvitationRole } from '@/modules/identity/invitations/application/organization-invitation.grant-authority.policy';
import type {
  CreateOrganizationInvitationInput,
  CreateOrganizationInvitationResult,
  OrganizationInvitationCreationRecordPort,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import { organizationSuspensionClosesSurface } from '@/modules/identity/membership/public/organization-admission';
import { isOrganizationContextAllowed } from '@/modules/identity/shared/application/organization-context-policy';
import {
  identityStoreUnavailable,
  invalidIdentityData,
  organizationStatusValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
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

/**
 * Locking the organization row serializes concurrent invitations for the same
 * organization, so the active-member check and the partial unique index cannot
 * be raced by two requests arriving together. The status is read under the
 * same lock so a suspension that commits first closes this surface (ADR-0188,
 * decision 3).
 */
const LOCK_ORGANIZATION_SQL = `
  SELECT id, name, status
  FROM organizations
  WHERE id = $1
  FOR UPDATE
`;
const ORGANIZATION_CODECS = {
  id: 'pg/text@1',
  name: 'pg/text@1',
  status: 'pg/text@1',
} as const;
const MEMBERSHIP_AUTHORITY_CODECS = {
  role: 'pg/text@1',
  membership_status: 'pg/text@1',
} as const;

function organizationName(value: unknown): string | undefined {
  return isRecord(value) ? stringValue(value, 'name') : undefined;
}

/** Sends an invitation, or resends it by superseding the open one. */
export class PostgresOrganizationInvitationCreateRepository
  implements OrganizationInvitationCreationRecordPort
{
  constructor(
    private readonly client: IdentityRepositoryClient,
    private readonly emailOutbox: EmailOutboxPort,
  ) {}

  async createInvitation(
    input: CreateOrganizationInvitationInput,
  ): Promise<CreateOrganizationInvitationResult> {
    if (
      input.context.userId !== input.invitedBy ||
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.organizationId.trim().length === 0 ||
      input.email.trim().length === 0 ||
      !/^[0-9a-f]{64}$/.test(input.tokenHash) ||
      input.expiresAt.getTime() <= input.now.getTime()
    ) {
      throw invalidInvitationInput();
    }

    try {
      return await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) => {
          await lockInvitationRecipient(transaction, input.email);
          const organizationRows = await identityRows(
            transaction,
            LOCK_ORGANIZATION_SQL,
            [input.organizationId],
            ORGANIZATION_CODECS,
          );
          const organizationRow = organizationRows[0];
          if (!isRecord(organizationRow)) throw invalidIdentityData();
          const name = organizationName(organizationRow);
          if (name === undefined) throw invalidIdentityData();

          // A suspension committed before this transaction boundary closes the
          // surface: no invitation and no email outbox request (ADR-0027 as
          // amended, #447).
          const organizationStatus = organizationStatusValue(
            organizationRow,
            'status',
          );
          if (organizationStatus === undefined) {
            throw invalidIdentityData();
          }
          if (organizationSuspensionClosesSurface(organizationStatus)) {
            return { kind: 'organization_suspended' };
          }

          // The inviter is read here, inside the transaction that commits the
          // invitation and its Email Delivery Request, so the message can name
          // who sent it (ADR-0121).
          const inviter = await transaction.orm.public.UserAccount.where({
            id: input.invitedBy,
          })
            .select('username')
            .first();
          const inviterUsername = inviter?.username;
          if (inviterUsername === undefined) {
            throw invalidIdentityData();
          }

          // The inviter's authority is re-evaluated under the Organization lock:
          // a disable or demotion that committed while this request waited
          // refuses the send, so a pending invitation cannot outlive the
          // authority that issued it (ADR-0188, decision 1).
          const inviterMembershipRows = await identityRows(
            transaction,
            LOCK_MEMBERSHIP_AUTHORITY_SQL,
            [input.organizationId, input.invitedBy],
            MEMBERSHIP_AUTHORITY_CODECS,
          );
          const inviterAuthority = membershipAuthority(
            inviterMembershipRows[0],
          );
          if (
            inviterAuthority?.status !== 'active' ||
            !mayGrantInvitationRole({
              callerRole: inviterAuthority.role,
              invitedRole: input.role,
            })
          ) {
            return { kind: 'caller_not_authorized' };
          }

          // An active member whose password identity carries this email.
          const activeMembership = await identityRows(
            transaction,
            `SELECT EXISTS (
               SELECT 1
               FROM organization_members AS membership
               JOIN auth_identities AS identity
                 ON identity.user_account_id = membership.user_account_id
               WHERE membership.organization_id = $1
                 AND membership.status = 'active'
                 AND identity.provider = 'password'
                 AND identity.canonical_email = $2
             ) AS active`,
            [input.organizationId, input.email],
            { active: 'pg/bool@1' },
          );
          if (activeMembership[0]?.['active'] === true) {
            return { kind: 'member_exists' };
          }

          // Resend supersedes the previous open token, which is also what keeps
          // the one-open-invitation index satisfiable. Closing a token here is
          // also what separates a resend from a first invitation in the trail.
          const superseded =
            await transaction.orm.public.OrganizationInvitation.where({
              organizationId: input.organizationId,
              email: input.email,
              consumedAt: null,
            }).updateAndCount({ consumedAt: input.now });
          await transaction.orm.public.OrganizationInvitation.create({
            id: input.invitationId,
            organizationId: input.organizationId,
            email: input.email,
            role: input.role,
            invitedBy: input.invitedBy,
            tokenHash: input.tokenHash,
            expiresAt: input.expiresAt,
            createdAt: input.now,
          });

          // Sealed here because the Organization name is only readable in this
          // transaction, and queued here so the invitation and the request that
          // emails its credential commit or roll back together (ADR-0074).
          const emailDeliveryRequestId = await this.emailOutbox.queue(
            createEmailDeliveryTransaction(transaction),
            {
              kind: 'organization_invite_email',
              organizationId: input.organizationId,
              inviterId: input.invitedBy,
              credentialId: input.invitationId,
              payload: {
                email: input.email,
                token: input.emailDelivery.token,
                expiresAt: input.expiresAt.toISOString(),
                organizationName: name,
                role: input.role,
                inviterUsername,
              },
              createdAt: input.emailDelivery.createdAt,
            },
          );

          // The audit event names the request that emails this invitation, so
          // support can show whether it reached the provider (#441).
          await recordOrganizationAuditEvent(
            transaction,
            auditStamp(input, input.invitedBy, input.now),
            {
              action: superseded > 0 ? 'invitation.resent' : 'invitation.sent',
              invitationId: input.invitationId,
              email: input.email,
              role: input.role,
              emailDeliveryRequestId,
            },
          );

          return { kind: 'created' };
        },
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw identityStoreUnavailable(error);
    }
  }
}
