import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { recoveryCodesVersion } from '@/modules/auth/mfa/application/mfa-policy';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresAuthMfaRepository } from './postgres-auth-mfa.repository';

const USER_ID = 'usr_01J00000000000000000000000';
const FACTOR_ID = 'mfa_01J00000000000000000000000';
const EMAIL = 'person@example.com';
const PASSWORD_HASH = 'a'.repeat(64);
const NOW = new Date('2026-09-19T00:00:00.000Z');
const TOTP_STEP = Math.floor(NOW.getTime() / 30_000);

const emailOutbox: EmailOutboxPort = {
  ...UNUSED_EMAIL_OUTBOX,
  queue: async () => 'edr_queued',
};

function repositoryOver(
  client: ConstructorParameters<typeof PostgresAuthMfaRepository>[0],
) {
  return new PostgresAuthMfaRepository(client, emailOutbox);
}

function notification() {
  return {
    kind: 'mfa_enabled_notification' as const,
    payload: { email: EMAIL },
    createdAt: NOW,
  };
}

describe('PostgresAuthMfaRepository Security journal', () => {
  it('writes mfa.factor_enabled with only the User Account id', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ factor_id: FACTOR_ID }],
      { canonicalEmail: EMAIL },
    ];

    await expect(
      repositoryOver(prisma.client()).confirmFactor({
        factorId: FACTOR_ID,
        userId: USER_ID,
        email: EMAIL,
        totpStep: TOTP_STEP,
        recoveryCodeHashes: ['b'.repeat(64)],
        emailDelivery: notification(),
        now: NOW,
      }),
    ).resolves.toBe(true);

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'mfa.factor_enabled',
        organizationId: null,
        userAccountId: USER_ID,
        state: {},
      }),
    ]);
  });

  it('does not enable a factor when the code leaves its window before the locks are held', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ factor_id: FACTOR_ID }],
      { canonicalEmail: EMAIL },
    ];

    await expect(
      repositoryOver(prisma.client()).confirmFactor({
        factorId: FACTOR_ID,
        userId: USER_ID,
        email: EMAIL,
        totpStep: TOTP_STEP - 2,
        recoveryCodeHashes: ['b'.repeat(64)],
        emailDelivery: notification(),
        now: NOW,
      }),
    ).resolves.toBe(false);

    expect(
      prisma.statements.some(({ name }) => name === 'userMfaFactor.updateMany'),
    ).toBe(false);
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('writes mfa.factor_removed with only the User Account id', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ canonical_email: EMAIL, password_hash: PASSWORD_HASH }],
      [{ factor_id: FACTOR_ID }],
    ];

    await expect(
      repositoryOver(prisma.client()).removeFactor({
        factorId: FACTOR_ID,
        userId: USER_ID,
        email: EMAIL,
        emailDelivery: undefined,
        now: NOW,
      }),
    ).resolves.toBe(true);

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'mfa.factor_removed',
        userAccountId: USER_ID,
        state: {},
      }),
    ]);
  });

  it('writes mfa.recovery_codes_regenerated with only the User Account id', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ canonical_email: EMAIL, password_hash: PASSWORD_HASH }],
      { factorId: FACTOR_ID, status: 'enabled', recoveryCodesRevision: 1n },
      [{ factor_id: FACTOR_ID }],
      { count: 1 },
    ];

    await expect(
      repositoryOver(prisma.client()).replaceRecoveryCodes({
        userId: USER_ID,
        factorId: FACTOR_ID,
        email: EMAIL,
        expectedPasswordHash: PASSWORD_HASH,
        version: recoveryCodesVersion(FACTOR_ID, 1n),
        totpStep: TOTP_STEP,
        recoveryCodeHashes: ['b'.repeat(64)],
        emailDelivery: notification(),
        now: NOW,
      }),
    ).resolves.toBe('replaced');

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'mfa.recovery_codes_regenerated',
        userAccountId: USER_ID,
        state: {},
      }),
    ]);
  });

  it('writes nothing when recovery-code regeneration is stale', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ canonical_email: EMAIL, password_hash: PASSWORD_HASH }],
      { factorId: FACTOR_ID, status: 'enabled', recoveryCodesRevision: 2n },
    ];

    await expect(
      repositoryOver(prisma.client()).replaceRecoveryCodes({
        userId: USER_ID,
        factorId: FACTOR_ID,
        email: EMAIL,
        expectedPasswordHash: PASSWORD_HASH,
        version: recoveryCodesVersion(FACTOR_ID, 1n),
        totpStep: TOTP_STEP,
        recoveryCodeHashes: ['b'.repeat(64)],
        emailDelivery: notification(),
        now: NOW,
      }),
    ).resolves.toBe('stale');
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails enabling a factor when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ factor_id: FACTOR_ID }],
      { canonicalEmail: EMAIL },
    ];

    await expect(
      repositoryOver(withFailingSecurityJournal(prisma)).confirmFactor({
        factorId: FACTOR_ID,
        userId: USER_ID,
        email: EMAIL,
        totpStep: TOTP_STEP,
        recoveryCodeHashes: ['b'.repeat(64)],
        emailDelivery: notification(),
        now: NOW,
      }),
    ).rejects.toThrow('journal unavailable');
  });

  it('fails removing a factor when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ canonical_email: EMAIL, password_hash: PASSWORD_HASH }],
      [{ factor_id: FACTOR_ID }],
    ];

    await expect(
      repositoryOver(withFailingSecurityJournal(prisma)).removeFactor({
        factorId: FACTOR_ID,
        userId: USER_ID,
        email: EMAIL,
        emailDelivery: undefined,
        now: NOW,
      }),
    ).rejects.toThrow('journal unavailable');
  });

  it('fails regenerating recovery codes when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'active' }],
      [{ canonical_email: EMAIL, password_hash: PASSWORD_HASH }],
      { factorId: FACTOR_ID, status: 'enabled', recoveryCodesRevision: 1n },
      [{ factor_id: FACTOR_ID }],
      { count: 1 },
    ];

    await expect(
      repositoryOver(withFailingSecurityJournal(prisma)).replaceRecoveryCodes({
        userId: USER_ID,
        factorId: FACTOR_ID,
        email: EMAIL,
        expectedPasswordHash: PASSWORD_HASH,
        version: recoveryCodesVersion(FACTOR_ID, 1n),
        totpStep: TOTP_STEP,
        recoveryCodeHashes: ['b'.repeat(64)],
        emailDelivery: notification(),
        now: NOW,
      }),
    ).rejects.toThrow('journal unavailable');
  });
});
