import {
  ACCOUNT_CLOSURE_CONFIRMATION_KIND,
  type EmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import {
  accountEmailErasureAction,
  isEmailDeliveryKind,
  isEmailErasureCandidate,
} from '@/modules/auth/email-delivery/application/outbox/account-email-erasure';
import type {
  EmailPayloadCipherPort,
  EmailPayloadContext,
} from '@/modules/auth/email-delivery/application/ports/email-payload-cipher.port';
import type {
  AccountErasureSubject,
  AccountOrganizationErasure,
  ErasureStoreStatus,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import type { Prisma } from '@prisma-client/client';

const PAGE_SIZE = 100;
// One attempt examines one page; the durable cursor resumes the rest.
const MAX_PAGES = 1;

export interface AccountEmailErasureResult {
  readonly status: ErasureStoreStatus;
  /** Exclusive id cursor to resume from after an incomplete attempt. */
  readonly cursor?: string;
}

function resultAt(
  status: ErasureStoreStatus,
  cursor: string | undefined,
): AccountEmailErasureResult {
  return cursor === undefined ? { status } : { status, cursor };
}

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

export async function eraseQueuedAccountEmail(
  transaction: Prisma.TransactionClient,
  createCipher: () => EmailPayloadCipherPort,
  subject: AccountErasureSubject,
  findInvitationCredentials: AccountOrganizationErasure<Prisma.TransactionClient>['findInvitationCredentials'],
  after?: string,
): Promise<AccountEmailErasureResult> {
  let cursor = after ?? '';
  let changed = false;
  let inProgress = false;
  let cipher: EmailPayloadCipherPort | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const pageStart = cursor === '' ? undefined : cursor;
    const rows = await transaction.emailDeliveryRequest.findMany({
      where: {
        status: 'queued',
        kind: { not: ACCOUNT_CLOSURE_CONFIRMATION_KIND },
        id: { gt: cursor },
        // The ownership index bounds this to the subject's rows; NULL keeps
        // pre-ownership rows reachable until the cursor passes them.
        OR: [{ userAccountId: subject.id }, { userAccountId: null }],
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

    const unrelated = await unrelatedAuthCredentials(
      transaction,
      rows,
      subject.id,
    );
    const invitationIds = credentialIds(rows, 'organization_invite_email');
    const invitations =
      invitationIds.length === 0
        ? []
        : await findInvitationCredentials(transaction, invitationIds);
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
      const invitation =
        kind === 'organization_invite_email' && credentialId !== null
          ? invitationsById.get(credentialId)
          : undefined;
      // The invitation and its outbox credential reference commit together.
      const unrelatedAuthCredential =
        (kind === 'verification_email' || kind === 'password_reset_email') &&
        credentialId !== null &&
        unrelated.has(credentialId);
      if (
        !isEmailErasureCandidate(
          subject,
          unrelatedAuthCredential,
          invitation,
          inviterId,
        )
      )
        continue;
      if (!isEmailDeliveryKind(kind) || payloadCiphertext === null)
        return resultAt('failed', pageStart);
      cipher ??= createCipher();
      const context: EmailPayloadContext = { id, kind };
      let payload: unknown;
      try {
        payload = JSON.parse(cipher.decrypt(payloadCiphertext, context));
      } catch {
        return resultAt('failed', pageStart);
      }
      const action = accountEmailErasureAction(
        kind,
        payload,
        inviterId ?? invitation?.invitedBy ?? null,
        subject,
      );
      if (action === 'invalid') return resultAt('failed', pageStart);
      if (action === 'keep') continue;
      const [clock] = await transaction.$queryRaw<
        readonly { now: Date }[]
      >`SELECT clock_timestamp() AS now`;
      if (clock === undefined) return resultAt('failed', pageStart);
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
                organizationId: null,
                inviterId: null,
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
    if (inProgress) return resultAt('in progress', pageStart);
    cursor = last.id;
    if (rows.length < PAGE_SIZE) break;
  }
  // A full final page may have more work; the cursor makes the next attempt
  // start after everything this one examined.
  if (cursor !== (after ?? '') && cursor !== '') {
    const more = await transaction.emailDeliveryRequest.findFirst({
      where: {
        status: 'queued',
        kind: { not: ACCOUNT_CLOSURE_CONFIRMATION_KIND },
        id: { gt: cursor },
        OR: [{ userAccountId: subject.id }, { userAccountId: null }],
      },
      select: { id: true },
    });
    if (more !== null) return resultAt('in progress', cursor);
  }
  return resultAt(changed ? 'erased' : 'already absent', undefined);
}
