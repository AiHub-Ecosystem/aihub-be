import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresPasswordChangeRepository } from './postgres-password-change.repository';

const USER_ID = 'usr_01J00000000000000000000000';
const NOW = new Date('2026-09-21T00:00:00.000Z');
const EXPECTED_HASH = 'a'.repeat(64);
const NEXT_HASH = 'b'.repeat(64);

const emailOutbox: EmailOutboxPort = {
  ...UNUSED_EMAIL_OUTBOX,
  queue: async () => 'edr_queued',
};

function input() {
  return {
    userId: USER_ID,
    expectedPasswordHash: EXPECTED_HASH,
    passwordHash: NEXT_HASH,
    session: { kind: 'refresh' as const, id: 'rfs_01J00000000000000000000000' },
    now: NOW,
    emailDelivery: {
      kind: 'password_changed_notification' as const,
      payload: { email: 'person@example.com' },
      createdAt: NOW,
    },
  };
}

function repositoryOver(
  client: ConstructorParameters<typeof PostgresPasswordChangeRepository>[0],
) {
  return new PostgresPasswordChangeRepository(client, emailOutbox);
}

describe('PostgresPasswordChangeRepository Security journal', () => {
  it('writes password.changed with only the User Account id', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [[{ status: 'active' }], [{ passwordHash: EXPECTED_HASH }]];

    await expect(
      repositoryOver(prisma.client()).changePassword(input()),
    ).resolves.toBe(true);

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'password.changed',
        organizationId: null,
        userAccountId: USER_ID,
        state: {},
      }),
    ]);
  });

  it('writes nothing when the expected password hash no longer matches', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ passwordHash: 'c'.repeat(64) }],
    ];

    await expect(
      repositoryOver(prisma.client()).changePassword(input()),
    ).resolves.toBe(false);
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails the password change when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [[{ status: 'active' }], [{ passwordHash: EXPECTED_HASH }]];

    await expect(
      repositoryOver(withFailingSecurityJournal(prisma)).changePassword(
        input(),
      ),
    ).rejects.toThrow('journal unavailable');
  });
});
