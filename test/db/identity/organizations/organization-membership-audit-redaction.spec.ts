import { ulid } from 'ulid';

import { createOperatorUserAccountClosureRepository } from '@/modules/auth/public/user-account-status';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';
import { queryRawRows } from '@/modules/persistence/persistence.module';

import { createPostgresAuthClient } from '../../auth/postgres-auth.client';
import { testDatabaseUrl } from '../../shared/database';
import {
  MembershipFixture,
  bearer,
  waitForBlockedBy,
  waitForQueryCapture,
} from '../support/membership-fixture';

const ORGANIZATION_ID = 'org_audit_redaction';
const fixture = new MembershipFixture({
  primaryOrganization: { id: ORGANIZATION_ID, name: 'Audit redaction' },
});
let authClient: ReturnType<typeof createPostgresAuthClient>;
let targetId: string;
let actorId: string;

beforeAll(async () => {
  await fixture.boot();
  authClient = createPostgresAuthClient(testDatabaseUrl());
});

afterAll(async () => {
  await authClient.close();
  await fixture.close();
});

beforeEach(async () => {
  await fixture.reseedPrimaryOrganization();
  actorId = await fixture.seedAccount('admin-actor');
  targetId = await fixture.seedAccount('admin-target');
  await fixture.seedMembership(actorId, 'admin', 'active');
  await fixture.seedMembership(targetId, 'admin', 'active');
});

function attemptDisable() {
  return fixture.app.inject({
    method: 'DELETE',
    url: `/v1/organizations/${ORGANIZATION_ID}/members/admin-target`,
    headers: { authorization: bearer(actorId) },
  });
}

function closeTarget(release = releaseClosingAccountMemberships) {
  return createOperatorUserAccountClosureRepository(
    authClient,
    release,
  ).closeUserAccount({
    user: targetId,
    actorUsername: 'admin-actor',
    reason: 'operator_decision',
    requestId: `req_${ulid()}`,
    occurredAt: new Date(),
    dryRun: false,
  });
}

async function deniedEvent() {
  return authClient.orm.public.OrganizationAuditEvent.where((f, { fns }) =>
    fns.and(f.targetId.eq(targetId), f.outcome.eq('denied')),
  )
    .select('targetLabel', 'actorUserAccountId', 'action')
    .first();
}

it('records the denial without the target username while closure holds the target', async () => {
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const closing = closeTarget(async (transaction, input) => {
    held.resolve();
    await resume.promise;
    return releaseClosingAccountMemberships(transaction, input);
  });
  try {
    await Promise.race([
      held.promise,
      closing.then(() => {
        throw new Error('Closure finished before taking the lock');
      }),
    ]);
    await expect(attemptDisable()).resolves.toMatchObject({ statusCode: 403 });
    await expect(deniedEvent()).resolves.toEqual({
      targetLabel: null,
      actorUserAccountId: actorId,
      action: 'membership.disabled',
    });
  } finally {
    resume.resolve();
    await closing;
  }
  await expect(closing).resolves.toMatchObject({ kind: 'closed' });
});

it('redacts the recorded target username when the denial append wins', async () => {
  const pause = fixture.identityClient.pauseAfterQueryContaining(
    'FROM user_accounts WHERE id = $1 FOR SHARE',
  );
  const denial = attemptDisable();
  let closing: ReturnType<typeof closeTarget> | undefined;
  try {
    await waitForQueryCapture(pause, 5_000);
    const pid = await fixture.identityClient.heldBackend();
    closing = closeTarget();
    await waitForBlockedBy(fixture.pool, pid, 2_000);
  } finally {
    pause.release();
    fixture.identityClient.disarm();
    await Promise.all([denial, closing]);
  }
  await expect(denial).resolves.toMatchObject({ statusCode: 403 });
  await expect(closing).resolves.toMatchObject({ kind: 'closed' });
  await expect(deniedEvent()).resolves.toMatchObject({
    targetLabel: 'admin-target',
  });
  await authClient.transaction((transaction) =>
    redactAccountAudit(transaction, [], targetId),
  );
  await expect(deniedEvent()).resolves.toMatchObject({ targetLabel: null });
});

it('redacts reciprocal transfer events in concurrent account erasures', async () => {
  await authClient.orm.public.UserAccount.where((f) =>
    f.id.in([actorId, targetId]),
  ).updateAndCount({ status: 'closed' });
  for (const [actor, target] of [
    [actorId, targetId],
    [targetId, actorId],
  ] as const) {
    await authClient.orm.public.OrganizationAuditEvent.create({
      id: `oae_${ulid()}`,
      organizationId: ORGANIZATION_ID,
      actorUserAccountId: actor,
      action: 'membership.owner_transferred',
      outcome: 'applied',
      targetType: 'membership',
      targetId: target,
      targetLabel: 'recipient',
      detail: { fromRole: 'admin', previousOwnerUsername: 'sender' },
      requestId: `req_${ulid()}`,
      occurredAt: new Date(),
    });
  }
  const actorLocked = Promise.withResolvers<void>();
  const targetLocked = Promise.withResolvers<void>();
  const redact = (id: string, locked: () => void, peer: Promise<void>) =>
    authClient.transaction(async (transaction) => {
      await queryRawRows<{ id: string }>(
        transaction,
        'SELECT id FROM user_accounts WHERE id = $1 FOR UPDATE',
        [id],
        { id: 'pg/text@1' },
      );
      locked();
      await peer;
      return redactAccountAudit(transaction, [], id);
    });
  await expect(
    Promise.all([
      redact(actorId, actorLocked.resolve, targetLocked.promise),
      redact(targetId, targetLocked.resolve, actorLocked.promise),
    ]),
  ).resolves.toEqual([2, 2]);
  await expect(
    authClient.orm.public.OrganizationAuditEvent.where({})
      .select('targetLabel', 'detail')
      .all(),
  ).resolves.toEqual([
    { targetLabel: null, detail: { fromRole: 'admin' } },
    { targetLabel: null, detail: { fromRole: 'admin' } },
  ]);
});
