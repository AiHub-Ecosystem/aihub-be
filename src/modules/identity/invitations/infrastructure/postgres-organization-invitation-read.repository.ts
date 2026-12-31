import { AppError } from '@/common/errors/app-error';
import type {
  ListOpenOrganizationInvitationsInput,
  OpenOrganizationInvitationRecord,
  OpenOrganizationInvitationRecordPort,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import { isOrganizationContextAllowed } from '@/modules/identity/shared/application/organization-context-policy';
import {
  identityStoreUnavailable,
  invalidIdentityData,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  type IdentityRepositoryClient,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { mapOpenOrganizationInvitation } from './map-open-organization-invitation';
import { invalidInvitationInput } from './organization-invitation-input';

/** Lists the open invitations of one Organization. */
export class PostgresOrganizationInvitationReadRepository
  implements OpenOrganizationInvitationRecordPort
{
  constructor(private readonly client: IdentityRepositoryClient) {}

  async listOpenInvitations(
    input: ListOpenOrganizationInvitationsInput,
  ): Promise<readonly OpenOrganizationInvitationRecord[]> {
    if (
      input.context.userId !== input.userId ||
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.userId.trim().length === 0 ||
      input.organizationId.trim().length === 0 ||
      !(input.now instanceof Date) ||
      Number.isNaN(input.now.getTime()) ||
      typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit <= 0 ||
      (input.after !== undefined &&
        (!(input.after.createdAt instanceof Date) ||
          Number.isNaN(input.after.createdAt.getTime()) ||
          typeof input.after.id !== 'string' ||
          input.after.id.trim().length === 0))
    ) {
      throw invalidInvitationInput();
    }

    // The issuer is read through the relation, so a broken identity projection
    // fails the whole list rather than silently dropping an actionable
    // invitation. `consumedAt` is the durable close signal for consumed,
    // superseded, and revoked invitations; expiry is evaluated against the
    // application clock. Keyset pagination orders by createdAt desc, id asc.
    const after = input.after;
    try {
      const open = await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) =>
          transaction.orm.public.OrganizationInvitation.where(
            (invitation, { fns }) =>
              fns.and(
                invitation.organizationId.eq(input.organizationId),
                invitation.consumedAt.eq(null),
                invitation.expiresAt.gt(input.now),
              ),
          )
            .with((query) =>
              after === undefined
                ? undefined
                : query.where((invitation, { fns }) =>
                    fns.or(
                      invitation.createdAt.lt(after.createdAt),
                      fns.and(
                        invitation.createdAt.eq(after.createdAt),
                        invitation.id.gt(after.id),
                      ),
                    ),
                  ),
            )
            .select('id', 'email', 'role', 'createdAt', 'expiresAt')
            .include('userAccounts', (user) => user.select('username'))
            .orderBy([
              (invitation) => invitation.createdAt.desc(),
              (invitation) => invitation.id.asc(),
            ])
            .limit(input.limit)
            .all(),
      );
      return open.map(({ userAccounts, ...invitation }) => {
        const item = mapOpenOrganizationInvitation({
          ...invitation,
          invitedByUsername: userAccounts?.username,
        });
        if (item === undefined) {
          throw invalidIdentityData();
        }
        return item;
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw identityStoreUnavailable(error);
    }
  }
}
