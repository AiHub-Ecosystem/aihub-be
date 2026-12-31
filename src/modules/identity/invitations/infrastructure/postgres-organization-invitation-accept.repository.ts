import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { mayGrantInvitationRole } from '@/modules/identity/invitations/application/organization-invitation.grant-authority.policy';
import type {
  AcceptOrganizationInvitationInput,
  AcceptOrganizationInvitationResult,
  OrganizationInvitationAcceptanceRecordPort,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import { organizationSuspensionClosesSurface } from '@/modules/identity/membership/public/organization-admission';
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
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { recordSecurityJournalEntry } from '@/modules/persistence/persistence.module';
import { invalidInvitationInput } from './organization-invitation-input';
import {
  SHARE_MEMBERSHIP_AUTHORITY_SQL,
  membershipAuthority,
} from './organization-invitation-membership-authority';

/**
 * The one lookup that may run unlocked: it finds the invitation by its token
 * hash and reads only the immutable key columns, so the transaction can take
 * the Organization lock first (ADR-0107's pattern for an unlocked read of an
 * immutable key). It deliberately includes consumed and expired rows; the
 * locked re-read below decides whether this is a new acceptance or a lost
 * acceptance response being retried.
 */
export const FIND_INVITATION_SQL = `
  SELECT id, organization_id
  FROM organization_invitations
  WHERE token_hash = $1
`;

/**
 * Acceptance holds the Organization row shared from here through the grant,
 * the token consumption, and the applied event. A disable, demotion, or
 * transfer takes the same row `FOR UPDATE` before it touches any membership,
 * so it either commits before this transaction's inviter read or waits behind
 * it — the inviter's authority cannot change inside the window the grant
 * decides in (ADR-0188, decision 2). `FOR SHARE` is the weakest lock that
 * gives that serialization, and it is the same first lock every other
 * invitation and membership transaction takes.
 */
export const LOCK_ORGANIZATION_FOR_ACCEPTANCE_SQL = `
  SELECT id, status
  FROM organizations
  WHERE id = $1
  FOR SHARE
`;

/**
 * Locks the invitation row the redemption contends on: two requests redeeming
 * one token serialize here, and the loser re-reads a consumed token. The
 * locked row decides whether that consumption is a same-account lost-response
 * replay or a refusal; an expired unconsumed token is refused here too.
 */
export const LOCK_INVITATION_SQL = `
  SELECT id, organization_id, email, role, invited_by, token_hash,
         consumed_at, expires_at
  FROM organization_invitations
  WHERE id = $1
  FOR UPDATE
`;

/**
 * The account must still be active where the membership is granted, not only at
 * the guard. A disabled account simply resolves no row here, so it lands in
 * the one generic token rejection rather than earning an outcome of its own.
 * The row is held shared so an Account closure, which takes it `FOR UPDATE`,
 * either commits first and resolves no row here or waits for this grant and
 * then releases the membership it created (ADR-0210).
 * Take the account lock before locking the Organization, as closure does.
 */
export const ACCEPTING_ACCOUNT_SQL = `
  SELECT identity.canonical_email
  FROM user_accounts AS account
  LEFT JOIN auth_identities AS identity
    ON identity.user_account_id = account.id
   AND identity.provider = 'password'
  WHERE account.id = $1
    AND account.status = 'active'
  FOR SHARE OF account
`;

/**
 * One statement for create and reactivate. A disabled membership takes the
 * role the invitation named; an already-active membership keeps the role it
 * has, because accepting an invitation must never re-scope a current member.
 */
export const UPSERT_MEMBERSHIP_SQL = `
  INSERT INTO organization_members (
    organization_id, user_account_id, role, status, created_at, updated_at
  ) VALUES ($1, $2, $3, 'active', $4, $4)
  ON CONFLICT (organization_id, user_account_id) DO UPDATE
  SET status = 'active',
      role = CASE
               WHEN organization_members.status = 'disabled'
               THEN EXCLUDED.role
               ELSE organization_members.role
             END
  RETURNING role
`;

/**
 * Reads the membership the acceptance is about to create or reactivate, so a
 * disabled row is known as a reactivation Lift entry rather than a new grant.
 */
export const LOCK_EXISTING_MEMBERSHIP_SQL = `
  SELECT status
  FROM organization_members
  WHERE organization_id = $1
    AND user_account_id = $2
  FOR UPDATE
`;

/** Proves that a consumed invitation was accepted by this same account. */
export const FIND_INVITATION_ACCEPTANCE_AUDIT_SQL = `
  SELECT 1 AS accepted
  FROM organization_audit_events
  WHERE organization_id = $3
    AND target_type = 'invitation'
    AND target_id = $1
    AND action = 'invitation.accepted'
    AND actor_user_account_id = $2
  LIMIT 1
`;

/** Reads the membership a consumed acceptance created or reactivated. */
export const FIND_ACCEPTED_MEMBERSHIP_SQL = `
  SELECT role, status
  FROM organization_members
  WHERE organization_id = $1
    AND user_account_id = $2
`;

/** Redeems an invitation token into a membership. */
export class PostgresOrganizationInvitationAcceptRepository
  implements OrganizationInvitationAcceptanceRecordPort
{
  constructor(private readonly client: IdentityRepositoryClient) {}

  async acceptInvitation(
    input: AcceptOrganizationInvitationInput,
  ): Promise<AcceptOrganizationInvitationResult> {
    if (
      input.context.userId !== input.userId ||
      !isOrganizationContextAllowed(input.context, { kind: 'forbidden' }) ||
      !/^[0-9a-f]{64}$/.test(input.tokenHash)
    ) {
      throw invalidInvitationInput();
    }

    try {
      return await identityTransaction(this.client, async (transaction) => {
        const foundRows = await identityRows(
          transaction,
          FIND_INVITATION_SQL,
          [input.tokenHash],
          { id: 'pg/text@1', organization_id: 'pg/text@1' },
        );
        const found = foundRows[0];
        if (!isRecord(found)) {
          return { kind: 'token_invalid' };
        }
        const foundId = stringValue(found, 'id');
        const foundOrganizationId = stringValue(found, 'organization_id');
        if (foundId === undefined || foundOrganizationId === undefined) {
          throw invalidIdentityData();
        }

        const [account] = await identityRows(
          transaction,
          ACCEPTING_ACCOUNT_SQL,
          [input.userId],
          { canonical_email: { codecId: 'pg/text@1', nullable: true } },
        );
        const organizationRows = await identityRows(
          transaction,
          LOCK_ORGANIZATION_FOR_ACCEPTANCE_SQL,
          [foundOrganizationId],
          { id: 'pg/text@1', status: 'pg/text@1' },
        );
        const organizationRow = organizationRows[0];
        if (!isRecord(organizationRow)) {
          throw invalidIdentityData();
        }
        const organizationStatus = organizationStatusValue(
          organizationRow,
          'status',
        );
        if (organizationStatus === undefined) {
          throw invalidIdentityData();
        }

        const invitationRows = await identityRows(
          transaction,
          LOCK_INVITATION_SQL,
          [foundId],
          {
            id: 'pg/text@1',
            organization_id: 'pg/text@1',
            email: 'pg/text@1',
            role: 'pg/text@1',
            invited_by: 'pg/text@1',
            token_hash: 'pg/text@1',
            consumed_at: { codecId: 'pg/timestamptz-date@1', nullable: true },
            expires_at: 'pg/timestamptz-date@1',
          },
        );
        const invitation = invitationRows[0];
        if (!isRecord(invitation)) {
          return { kind: 'token_invalid' };
        }

        const invitationId = stringValue(invitation, 'id');
        const organizationId = stringValue(invitation, 'organization_id');
        const invitedEmail = stringValue(invitation, 'email');
        const invitedRole = membershipRoleValue(invitation, 'role');
        const inviterId = stringValue(invitation, 'invited_by');
        if (
          invitationId === undefined ||
          organizationId === undefined ||
          invitedEmail === undefined ||
          invitedRole === undefined ||
          inviterId === undefined
        ) {
          throw invalidIdentityData();
        }

        // The token state is re-decided on the locked row. A consumed row may
        // be the retry of a response lost after this transaction committed;
        // expiry is enforced below only for a new acceptance.
        const consumedAt =
          invitation['consumed_at'] === null
            ? null
            : dateValue(invitation, 'consumed_at');
        const expiresAt = dateValue(invitation, 'expires_at');
        if (
          stringValue(invitation, 'token_hash') !== input.tokenHash ||
          expiresAt === undefined ||
          expiresAt === null ||
          (invitation['consumed_at'] !== null && !(consumedAt instanceof Date))
        ) {
          return { kind: 'token_invalid' };
        }

        // A wrong-account attempt leaves the invitation untouched, so nobody
        // can burn someone else's invitation by trying it. A missing row is a
        // disabled or unknown account: the same generic rejection.
        const accountMatches =
          isRecord(account) &&
          stringValue(account, 'canonical_email') === invitedEmail;

        if (consumedAt instanceof Date) {
          if (!isRecord(account)) {
            return { kind: 'token_invalid' };
          }

          // `consumed_at` also closes a revoked invitation, so the acceptance
          // audit is what distinguishes a lost success from a revoked token.
          const acceptedRows = await identityRows(
            transaction,
            FIND_INVITATION_ACCEPTANCE_AUDIT_SQL,
            [invitationId, input.userId, organizationId],
            { accepted: 'pg/int4@1' },
          );
          if (!isRecord(acceptedRows[0])) {
            return { kind: 'token_invalid' };
          }

          const membershipRows = await identityRows(
            transaction,
            FIND_ACCEPTED_MEMBERSHIP_SQL,
            [organizationId, input.userId],
            { role: 'pg/text@1', status: 'pg/text@1' },
          );
          const replayMembership = membershipRows[0];
          if (
            !isRecord(replayMembership) ||
            replayMembership['status'] !== 'active'
          ) {
            return { kind: 'token_invalid' };
          }
          const replayRole = membershipRoleValue(replayMembership, 'role');
          if (replayRole === undefined) {
            throw invalidIdentityData();
          }

          return {
            kind: 'accepted',
            organizationId,
            role: replayRole,
          };
        }

        if (!accountMatches) {
          return { kind: 'token_invalid' };
        }

        if (expiresAt.getTime() <= input.now.getTime()) {
          return { kind: 'token_invalid' };
        }

        // A suspension committed before this transaction's Organization lock
        // closes the surface: the token is not consumed.
        if (organizationSuspensionClosesSurface(organizationStatus)) {
          return { kind: 'organization_suspended' };
        }

        // ADR-0188 (decision 1): the invitation's authority is only as good
        // as the inviter's current Membership. An inviter who was disabled,
        // demoted, or has transferred ownership since the invitation was
        // issued can no longer grant the named role, so acceptance refuses
        // here — under the same Organization lock the grant commits through —
        // rather than letting a stale grant through. The refusal is the
        // generic token rejection, so it reveals nothing about the
        // Organization's members.
        const inviterRows = await identityRows(
          transaction,
          SHARE_MEMBERSHIP_AUTHORITY_SQL,
          [organizationId, inviterId],
          { role: 'pg/text@1', membership_status: 'pg/text@1' },
        );
        const inviter = membershipAuthority(inviterRows[0]);
        if (
          inviter?.status !== 'active' ||
          !mayGrantInvitationRole({
            callerRole: inviter.role,
            invitedRole,
          })
        ) {
          return { kind: 'inviter_unauthorized' };
        }

        const existingRows = await identityRows(
          transaction,
          LOCK_EXISTING_MEMBERSHIP_SQL,
          [organizationId, input.userId],
          { status: 'pg/text@1' },
        );
        const existing = existingRows[0];
        const reactivating =
          isRecord(existing) && existing['status'] === 'disabled';

        const membershipRows = await identityRows(
          transaction,
          UPSERT_MEMBERSHIP_SQL,
          [organizationId, input.userId, invitedRole, input.now],
          { role: 'pg/text@1' },
        );
        const membershipRow = membershipRows[0];
        const grantedRole = isRecord(membershipRow)
          ? membershipRoleValue(membershipRow, 'role')
          : undefined;
        if (grantedRole === undefined) {
          throw invalidIdentityData();
        }

        await transaction.orm.public.OrganizationInvitation.where({
          tokenHash: input.tokenHash,
          consumedAt: null,
        }).updateAndCount({ consumedAt: input.now });

        // The granted role, not the invited one: an already-active membership
        // keeps the authority it has, and the trail must say what was granted.
        await recordOrganizationAuditEvent(
          transaction,
          auditStamp({ ...input, organizationId }, input.userId, input.now),
          {
            action: 'invitation.accepted',
            invitationId,
            email: invitedEmail,
            role: grantedRole,
          },
        );
        if (reactivating) {
          await recordSecurityJournalEntry(transaction, {
            act: 'membership.reactivated',
            organizationId,
            userAccountId: input.userId,
            state: { role: grantedRole },
          });
        }

        return { kind: 'accepted', organizationId, role: grantedRole };
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw identityStoreUnavailable(error);
    }
  }
}
