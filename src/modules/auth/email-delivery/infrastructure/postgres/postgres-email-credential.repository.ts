import type {
  EmailCredentialActionabilityPort,
  EmailCredentialState,
} from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';

import { authStoreError } from '@/modules/auth/shared/infrastructure/auth-row';
import type { AuthSqlClient } from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';

/** The two columns of a credential row that decide whether it can be acted on. */
interface CredentialState {
  readonly expiresAt: Date;
  readonly consumedAt: Date | null;
  /** Set for an invitation: whose Organization it admits a member to. */
  readonly organization?: { readonly status: string };
}

const CREDENTIAL = { expiresAt: true, consumedAt: true } as const;
const INVITATION_CREDENTIAL = {
  ...CREDENTIAL,
  organization: { select: { status: true } },
} as const;

export class PostgresEmailCredentialRepository
  implements EmailCredentialActionabilityPort
{
  constructor(private readonly client: AuthSqlClient) {}

  /**
   * Only the hash is read back, so a dispatch decision cannot leak a raw token,
   * and nothing here logs: the answer is a bounded state, not a reason. A row
   * whose columns are not the shape the table declares is refused rather than
   * read, so a malformed projection cannot decide a dispatch as `actionable`.
   */
  async check(input: {
    readonly kind: EmailDeliveryKind;
    readonly tokenHash: string;
    readonly now: Date;
  }): Promise<EmailCredentialState> {
    const row = await this.credential(input.kind, input.tokenHash);
    if (row === null) {
      return 'missing';
    }

    const { expiresAt, consumedAt } = row;
    // The generated client types both columns, but a row the table could not
    // have produced is refused rather than decided on.
    if (
      !(expiresAt instanceof Date) ||
      Number.isNaN(expiresAt.getTime()) ||
      (consumedAt !== null &&
        (!(consumedAt instanceof Date) || Number.isNaN(consumedAt.getTime())))
    ) {
      throw authStoreError('Email credential data is invalid');
    }

    // A suspended Organization cannot accept a member, and its queued
    // invitations stop going out too, including ones queued before the
    // suspension (#441). Only a known-active Organization keeps them open.
    if (
      row.organization !== undefined &&
      row.organization.status !== 'active'
    ) {
      return 'closed';
    }
    if (expiresAt.getTime() <= input.now.getTime()) {
      return 'expired';
    }
    return consumedAt === null ? 'actionable' : 'closed';
  }

  /**
   * The three credential tables share one shape: a unique token hash, an
   * expiry, and a nullable durable close. `consumedAt` is that close:
   * verification consumed or superseded, password reset consumed, invitation
   * accepted, superseded, or revoked. A kind with no credential has none.
   */
  private async credential(
    kind: EmailDeliveryKind,
    tokenHash: string,
  ): Promise<CredentialState | null> {
    const where = { tokenHash };
    // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- kinds without a credential table answer null
    switch (kind) {
      case 'verification_email':
        return this.client.emailVerificationToken.findUnique({
          where,
          select: CREDENTIAL,
        });
      case 'password_reset_email':
        return this.client.passwordResetToken.findUnique({
          where,
          select: CREDENTIAL,
        });
      case 'organization_invite_email':
        return this.client.organizationInvitation.findUnique({
          where,
          select: INVITATION_CREDENTIAL,
        });
      default:
        return Promise.resolve(null);
    }
  }
}
