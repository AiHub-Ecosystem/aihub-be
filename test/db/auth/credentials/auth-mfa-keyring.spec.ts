import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import type { MfaSessionProof } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { resealMfaFactors } from '@/modules/auth/mfa/application/mfa-keyring';
import {
  hashMfaRecoveryCode,
  matchingTotpStep,
} from '@/modules/auth/mfa/application/mfa-policy';
import { AuthMfaCipher } from '@/modules/auth/mfa/infrastructure/auth-mfa-secret.cipher';
import { PostgresMfaKeyringRepository } from '@/modules/auth/mfa/infrastructure/postgres-mfa-keyring.repository';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
  withAuthDatabaseClock,
} from '../postgres-auth.client';

const NOW = new Date(59_000);
const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const OLD_KEY = Buffer.alloc(32, 1).toString('base64');
const NEXT_KEY = Buffer.alloc(32, 2).toString('base64');
const previous = new AuthMfaCipher({
  currentKeyId: 'old',
  keys: { old: OLD_KEY },
});
const switched = new AuthMfaCipher({
  currentKeyId: 'next',
  keys: { old: OLD_KEY, next: NEXT_KEY },
});

let pool: Pool;
let client: PostgresAuthClient;
let repository: PostgresMfaKeyringRepository;
let sessions: PostgresWebSessionRepository;

beforeAll(() => {
  pool = createTestPool();
  client = withAuthDatabaseClock(
    createPostgresAuthClient(testDatabaseUrl()),
    () => NOW,
  );
  repository = new PostgresMfaKeyringRepository(client);
  sessions = new PostgresWebSessionRepository(client);
});
afterAll(async () => {
  await client.close();
  await pool.end();
});
beforeEach(async () => {
  await resetIdentityTables(pool);
});

async function seedFactor(status: 'pending' | 'enabled' = 'enabled') {
  const userId = `usr_${ulid()}`;
  const factorId = `mfa_${ulid()}`;
  await client.orm.public.UserAccount.create({
    id: userId,
    username: `user_${ulid().toLowerCase()}`,
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  await client.orm.public.AuthIdentity.create({
    id: `auth_${ulid()}`,
    userAccountId: userId,
    provider: 'password',
    canonicalEmail: `${userId}@example.com`,
    passwordHash: ARGON2ID_DUMMY_HASH,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const sealed = previous.encrypt(SEED, { userId, factorId });
  await client.orm.public.UserMfaFactor.create({
    factorId,
    userAccountId: userId,
    secretKeyId: sealed.keyId,
    secretCiphertext: sealed.ciphertext,
    status,
    lastTotpStep: 0n,
    recoveryCodesRevision: 7n,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return {
    userId,
    factorId,
    keyId: sealed.keyId,
    ciphertext: sealed.ciphertext,
  };
}

function replacement(factor: Awaited<ReturnType<typeof seedFactor>>) {
  return {
    factorId: factor.factorId,
    sourceKeyId: factor.keyId,
    sourceCiphertext: factor.ciphertext,
    ...switched.encrypt(
      switched.decrypt(factor.keyId, factor.ciphertext, factor),
      factor,
    ),
  };
}

function createSession(userId: string, mfaProof: MfaSessionProof) {
  return sessions.createWebSession({
    userId,
    sessionId: `wbs_${ulid()}`,
    expectedPasswordHash: ARGON2ID_DUMMY_HASH,
    token: {
      raw: 'synthetic',
      hash: hashMfaRecoveryCode(ulid()),
      expiresAt: new Date(NOW.getTime() + 60_000),
    },
    mfaProof,
    now: NOW,
  });
}

describe('MFA re-sealing on PostgreSQL', () => {
  it('lists both statuses in bounded pages and reports per-key references', async () => {
    const enabled = await seedFactor();
    const pending = await seedFactor('pending');
    const first = await repository.listFactorsOutsideKey({
      keyId: 'next',
      afterFactorId: '',
      limit: 1,
    });
    expect(first).toEqual([enabled]);
    expect(
      await repository.listFactorsOutsideKey({
        keyId: 'next',
        afterFactorId: enabled.factorId,
        limit: 1,
      }),
    ).toEqual([pending]);
    expect(await repository.keyReferences()).toEqual([
      { keyId: 'old', pending: 1, enabled: 1 },
    ]);
    expect(await repository.countFactorsOutsideKey('next')).toBe(2);
  });

  it('verifies the previous-key seed after switching, and preserves replay state during concurrent sign-in', async () => {
    const factor = await seedFactor();
    const plaintext = switched.decrypt(factor.keyId, factor.ciphertext, factor);
    const step = matchingTotpStep(plaintext, '287082', NOW);
    expect(step).toBe(1);
    if (step === undefined) throw new Error('public vector did not verify');
    const proof = { kind: 'totp', factorId: factor.factorId, step } as const;
    const [resealed, admitted] = await Promise.all([
      repository.resealFactor(replacement(factor)),
      createSession(factor.userId, proof),
    ]);
    expect([resealed, admitted]).toEqual([true, true]);
    const stored = await client.orm.public.UserMfaFactor.where({
      factorId: factor.factorId,
    }).first();
    if (stored === null) throw new Error('factor is missing');
    expect(stored).toMatchObject({
      secretKeyId: 'next',
      status: 'enabled',
      lastTotpStep: 1n,
      recoveryCodesRevision: 7n,
      updatedAt: NOW,
    });
    const after = switched.decrypt(
      stored.secretKeyId,
      stored.secretCiphertext,
      factor,
    );
    expect(matchingTotpStep(after, '287082', NOW)).toBe(1);
    expect(await createSession(factor.userId, proof)).toBe(false);
  });

  it('allows only one of two workers to replace the same ciphertext', async () => {
    const factor = await seedFactor('pending');
    const results = await Promise.all([
      repository.resealFactor(replacement(factor)),
      repository.resealFactor(replacement(factor)),
    ]);
    expect(results.sort()).toEqual([false, true]);
    const stored = await client.orm.public.UserMfaFactor.where({
      factorId: factor.factorId,
    }).first();
    if (stored === null) throw new Error('factor is missing');
    expect(stored.status).toBe('pending');
    expect(
      switched.decrypt(stored.secretKeyId, stored.secretCiphertext, factor),
    ).toBe(SEED);
  });

  it('checks the old ciphertext even when another writer keeps the same key ID', async () => {
    const factor = await seedFactor();
    const changed = previous.encrypt(SEED, factor);
    await client.orm.public.UserMfaFactor.where({
      factorId: factor.factorId,
    }).updateFirst({ secretCiphertext: changed.ciphertext });
    expect(await repository.resealFactor(replacement(factor))).toBe(false);
    const stored = await client.orm.public.UserMfaFactor.where({
      factorId: factor.factorId,
    }).first();
    expect(stored?.secretCiphertext).toBe(changed.ciphertext);
  });

  it('does not restore a removed factor or overwrite a replacement enrollment', async () => {
    const factor = await seedFactor('pending');
    await client.orm.public.UserMfaFactor.where({
      factorId: factor.factorId,
    }).deleteFirst();
    expect(await repository.resealFactor(replacement(factor))).toBe(false);
    const newFactorId = `mfa_${ulid()}`;
    const fresh = previous.encrypt('JBSWY3DPEHPK3PXP', {
      userId: factor.userId,
      factorId: newFactorId,
    });
    await client.orm.public.UserMfaFactor.create({
      factorId: newFactorId,
      userAccountId: factor.userId,
      secretKeyId: fresh.keyId,
      secretCiphertext: fresh.ciphertext,
      status: 'pending',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(await repository.resealFactor(replacement(factor))).toBe(false);
    expect(
      await client.orm.public.UserMfaFactor.aggregate((aggregate) => ({
        count: aggregate.count(),
      })).then(({ count }) => count),
    ).toBe(1);
    const stored = await client.orm.public.UserMfaFactor.where({
      factorId: newFactorId,
    }).first();
    expect(stored?.secretCiphertext).toBe(fresh.ciphertext);
  });

  it('resumes a partially completed pass while skipping and counting unreadable rows', async () => {
    const first = await seedFactor();
    await seedFactor('pending');
    const broken = await seedFactor();
    await client.orm.public.UserMfaFactor.where({
      factorId: broken.factorId,
    }).updateFirst({ secretKeyId: 'missing' });
    await repository.resealFactor(replacement(first));
    await expect(
      resealMfaFactors({
        repository,
        cipher: switched,
        targetKeyId: 'next',
        batchSize: 1,
      }),
    ).resolves.toMatchObject({
      kind: 'completed',
      summary: { scanned: 2, resealed: 1, unreadable: 1, remaining: 1 },
    });
    expect(await repository.countFactorsOutsideKey('next')).toBe(1);
  });

  it('consumes a Recovery Code at most once without reading an unreadable seed', async () => {
    const factor = await seedFactor();
    const codeHash = hashMfaRecoveryCode('ABCD-EFGH-IJKL-MNOP');
    await client.orm.public.UserMfaFactor.where({
      factorId: factor.factorId,
    }).updateFirst({ secretKeyId: 'missing', secretCiphertext: 'unreadable' });
    await client.orm.public.UserMfaRecoveryCode.create({
      userAccountId: factor.userId,
      codeHash,
      createdAt: NOW,
    });
    const results = await Promise.all([
      createSession(factor.userId, { kind: 'recovery', codeHash }),
      createSession(factor.userId, { kind: 'recovery', codeHash }),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(
      await client.orm.public.WebSession.aggregate((aggregate) => ({
        count: aggregate.count(),
      })).then(({ count }) => count),
    ).toBe(1);
    expect(
      (await client.orm.public.UserMfaRecoveryCode.first())?.consumedAt,
    ).toEqual(NOW);
  });
});
