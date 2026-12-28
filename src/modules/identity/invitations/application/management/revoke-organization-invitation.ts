import { AppError } from '@/common/errors/app-error';
import type { RequestContext } from '@/common/request-context/request-context';

import type { OrganizationInvitationRevocationRecordPort } from '@/modules/identity/invitations/application/organization-invitation.port';
import { INVITATION_REVOCATION_FORBIDDEN_MESSAGE } from '@/modules/identity/invitations/application/organization-invitation.revocation-policy';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';
import {
  forbidden,
  requireMembershipOfOpenOrganization,
} from '@/modules/identity/membership/public/organization-admission';

export interface RevokeOrganizationInvitationCommand {
  readonly context: RequestContext;
  readonly userId: string;
  readonly organizationId: string;
  readonly invitationId: string;
}

/**
 * Closes one Organization Invitation. An already closed or expired invitation
 * is a successful retry, while the repository owns target authorization under
 * the same row lock as the durable close.
 */
export class RevokeOrganizationInvitation {
  constructor(
    private readonly membership: Pick<
      OrganizationMembershipPort,
      'resolveMembership'
    >,
    private readonly invitations: OrganizationInvitationRevocationRecordPort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async revoke(input: RevokeOrganizationInvitationCommand): Promise<void> {
    const caller = await requireMembershipOfOpenOrganization(
      this.membership,
      {
        context: input.context,
        userId: input.userId,
        organizationId: input.organizationId,
      },
      INVITATION_REVOCATION_FORBIDDEN_MESSAGE,
    );

    const result = await this.invitations.revokeInvitation({
      context: input.context,
      actorUserId: input.userId,
      organizationId: input.organizationId,
      invitationId: input.invitationId,
      now: this.now(),
    });

    if (result.kind === 'not_found') {
      if (caller.role === 'member') {
        throw forbidden(INVITATION_REVOCATION_FORBIDDEN_MESSAGE);
      }
      throw new AppError({
        code: 'NOT_FOUND',
        message: 'Organization invitation was not found',
        retryable: false,
      });
    }

    if (result.kind === 'organization_suspended') {
      throw forbidden(INVITATION_REVOCATION_FORBIDDEN_MESSAGE);
    }
  }
}
