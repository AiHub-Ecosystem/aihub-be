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
import {
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import { and, or } from '@prisma/orm-postgres/orm-client';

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
  transaction: PrismaTransactionClient,
  rows: readonly OutboxCandidate[],
  userAccountId: string,
): Promise<ReadonlySet<string>> {
  const verification = credentialIds(rows, 'verification_email');
  const resets = credentialIds(rows, 'password_reset_email');
  const verificationRows =
    verification.length === 0
      ? []
      : await transaction.orm.public.EmailVerificationToken.where((f) =>
          and(f.id.in(verification), f.userAccountId.neq(userAccountId)),
        )
          .select('id')
          .all();
  const resetRows =
    resets.length === 0
      ? []
      : await transaction.orm.public.PasswordResetToken.where((f) =>
          and(f.id.in(resets), f.userAccountId.neq(userAccountId)),
        )
          .select('id')
          .all();
  return new Set([...verificationRows, ...resetRows].map(({ id }) => id));
}

export async function eraseQueuedAccountEmail(
  transaction: PrismaTransactionClient,
  createCipher: () => EmailPayloadCipherPort,
  subject: AccountErasureSubject,
  findInvitationCredentials: AccountOrganizationErasure<PrismaTransactionClient>['findInvitationCredentials'],
  after?: string,
): Promise<AccountEmailErasureResult> {
  let cursor = after ?? '';
  let changed = false;
  let inProgress = false;
  let cipher: EmailPayloadCipherPort | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const pageStart = cursor === '' ? undefined : cursor;
    const rows = await transaction.orm.public.EmailDeliveryRequest.where((f) =>
      and(
        f.status.eq('queued'),
        f.kind.neq(ACCOUNT_CLOSURE_CONFIRMATION_KIND),
        f.id.gt(cursor),
        // The ownership index bounds this to the subject's rows; NULL keeps
        // pre-ownership rows reachable until the cursor passes them.
        or(f.userAccountId.eq(subject.id), f.userAccountId.eq(null)),
      ),
    )
      .orderBy((f) => f.id.asc())
      .limit(PAGE_SIZE)
      .select('id', 'kind', 'inviterId', 'credentialId', 'payloadCiphertext')
      .all();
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
      const [clock] = await queryRawRows<{ now: Date }>(
        transaction,
        'SELECT clock_timestamp() AS now',
        [],
        { now: 'pg/timestamptz-date@1' },
      );
      if (clock === undefined) return resultAt('failed', pageStart);
      const count = await transaction.orm.public.EmailDeliveryRequest.where(
        (f) =>
          and(
            f.id.eq(id),
            f.status.eq('queued'),
            f.payloadCiphertext.eq(payloadCiphertext),
            or(
              f.leaseOwner.eq(null),
              f.leaseExpiresAt.eq(null),
              f.leaseExpiresAt.lte(clock.now),
            ),
          ),
      ).updateAndCount(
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
      );
      if (count > 0) {
        changed = true;
      } else {
        const current = await transaction.orm.public.EmailDeliveryRequest.where(
          { id },
        )
          .select('status')
          .first();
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
    const more = await transaction.orm.public.EmailDeliveryRequest.where((f) =>
      and(
        f.status.eq('queued'),
        f.kind.neq(ACCOUNT_CLOSURE_CONFIRMATION_KIND),
        f.id.gt(cursor),
        or(f.userAccountId.eq(subject.id), f.userAccountId.eq(null)),
      ),
    )
      .select('id')
      .first();
    if (more !== null) return resultAt('in progress', cursor);
  }
  return resultAt(changed ? 'erased' : 'already absent', undefined);
}
