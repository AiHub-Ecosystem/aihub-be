import {
  EMAIL_KIND_POLICIES,
  type EmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import type {
  EmailPayloadCipherPort,
  EmailPayloadContext,
} from '@/modules/auth/email-delivery/application/email-payload-cipher.port';
import {
  ACCOUNT_CLOSURE_CONFIRMATION_KIND,
  accountEmailErasureAction,
} from '@/modules/auth/email-delivery/application/outbox/account-email-erasure';
import type {
  AccountErasureSubject,
  ErasureStoreStatus,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import type { Prisma } from '@prisma-client/client';

const PAGE_SIZE = 100;

interface OutboxCandidate {
  readonly kind: string;
  readonly credentialId: string | null;
}

function credentialIds(
  rows: readonly OutboxCandidate[],
  kind: EmailDeliveryKind,
): string[] {
  return rows.flatMap((row) =>
    row.kind === kind && row.credentialId !== null ? [row.credentialId] : [],
  );
}

async function unrelatedAuthCredentials(
  transaction: Prisma.TransactionClient,
  rows: readonly OutboxCandidate[],
  userAccountId: string,
): Promise<ReadonlySet<string>> {
  const verification = credentialIds(rows, 'verification_email');
  const resets = credentialIds(rows, 'password_reset_email');
  const select = { id: true } as const;
  const other = { not: userAccountId };
  const verificationRows =
    verification.length === 0
      ? []
      : await transaction.emailVerificationToken.findMany({
          where: { id: { in: verification }, userAccountId: other },
          select,
        });
  const resetRows =
    resets.length === 0
      ? []
      : await transaction.passwordResetToken.findMany({
          where: { id: { in: resets }, userAccountId: other },
          select,
        });
  return new Set([...verificationRows, ...resetRows].map(({ id }) => id));
}

function isEmailDeliveryKind(kind: string): kind is EmailDeliveryKind {
  return Object.hasOwn(EMAIL_KIND_POLICIES, kind);
}

export async function eraseQueuedAccountEmail(
  transaction: Prisma.TransactionClient,
  createCipher: () => EmailPayloadCipherPort,
  subject: AccountErasureSubject,
): Promise<ErasureStoreStatus> {
  let cursor = '';
  let changed = false;
  let inProgress = false;
  let cipher: EmailPayloadCipherPort | undefined;
  const upperBound = await transaction.emailDeliveryRequest.findFirst({
    where: { status: 'queued' },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  if (upperBound === null) return 'already absent';
  while (true) {
    const rows = await transaction.emailDeliveryRequest.findMany({
      where: {
        status: 'queued',
        kind: { not: ACCOUNT_CLOSURE_CONFIRMATION_KIND },
        id: { gt: cursor, lte: upperBound.id },
      },
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
      select: {
        id: true,
        kind: true,
        inviterId: true,
        credentialId: true,
        payloadCiphertext: true,
      },
    });
    const last = rows.at(-1);
    if (last === undefined) break;
    cursor = last.id;

    const unrelated = await unrelatedAuthCredentials(
      transaction,
      rows,
      subject.id,
    );
    const invitationIds = credentialIds(rows, 'organization_invite_email');
    const invitations =
      invitationIds.length === 0
        ? []
        : await transaction.organizationInvitation.findMany({
            where: { id: { in: invitationIds } },
            select: { id: true, email: true, invitedBy: true },
          });
    const invitationsById = new Map(
      invitations.map((invitation) => [invitation.id, invitation]),
    );

    for (const {
      id,
      kind,
      inviterId,
      credentialId,
      payloadCiphertext,
    } of rows) {
      if (
        (kind === 'verification_email' || kind === 'password_reset_email') &&
        credentialId !== null &&
        unrelated.has(credentialId)
      )
        continue;
      const invitation =
        kind === 'organization_invite_email' && credentialId !== null
          ? invitationsById.get(credentialId)
          : undefined;
      // The invitation and its outbox credential reference commit together.
      if (
        invitation !== undefined &&
        inviterId !== subject.id &&
        invitation.invitedBy !== subject.id &&
        !subject.canonicalEmails.includes(invitation.email)
      )
        continue;
      if (!isEmailDeliveryKind(kind) || payloadCiphertext === null)
        return 'failed';
      cipher ??= createCipher();
      const context: EmailPayloadContext = { id, kind };
      let payload: unknown;
      try {
        payload = JSON.parse(cipher.decrypt(payloadCiphertext, context));
      } catch {
        return 'failed';
      }
      const action = accountEmailErasureAction(
        kind,
        payload,
        inviterId ?? invitation?.invitedBy ?? null,
        subject,
      );
      if (action === 'invalid') return 'failed';
      if (action === 'keep') continue;
      const [clock] = await transaction.$queryRaw<
        readonly { now: Date }[]
      >`SELECT clock_timestamp() AS now`;
      if (clock === undefined) return 'failed';
      const { count } = await transaction.emailDeliveryRequest.updateMany({
        where: {
          id,
          status: 'queued',
          payloadCiphertext,
          OR: [
            { leaseOwner: null },
            { leaseExpiresAt: null },
            { leaseExpiresAt: { lte: clock.now } },
          ],
        },
        data:
          typeof action === 'object'
            ? { payloadCiphertext: cipher.encrypt(action.rewrite, context) }
            : {
                status: 'cancelled',
                payloadCiphertext: null,
                completedAt: clock.now,
                cancelReason: 'not_actionable',
                leaseOwner: null,
                leaseExpiresAt: null,
              },
      });
      if (count > 0) {
        changed = true;
      } else {
        const current = await transaction.emailDeliveryRequest.findUnique({
          where: { id },
          select: { status: true },
        });
        inProgress ||= current?.status === 'queued';
      }
    }
  }
  if (inProgress) return 'in progress';
  return changed ? 'erased' : 'already absent';
}
