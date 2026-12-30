import { admitSessionContinuation } from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';
import { insertRefreshSession } from '@/modules/auth/shared/infrastructure/local-auth-statements';
import { insertWebSession } from '@/modules/auth/shared/infrastructure/web-session-statements';
import type { PrismaTransactionClient } from '@/modules/persistence/persistence.module';
import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';

const refreshToken = {
  id: 'rft_01J00000000000000000000000',
  familyId: 'rfs_01J00000000000000000000000',
  raw: 'raw',
  hash: 'a'.repeat(64),
  expiresAt: new Date(0),
};
const refreshRow = {
  userId: 'usr_1',
  token: refreshToken,
  issuedAt: new Date(0),
};
const webRow = {
  id: 'wbs_1',
  userId: 'usr_1',
  tokenHash: 'a'.repeat(64),
  createdAt: new Date(0),
  expiresAt: new Date(1),
};

function clientThatStores() {
  const refreshCreate = jest.fn(async () => ({}));
  const webCreate = jest.fn(async () => ({}));
  const client = prismaFromLegacyUnsafe({
    invalidated: false,
    refreshToken: { create: refreshCreate },
    webSession: { create: webCreate },
  }) as PrismaTransactionClient;
  return { client, refreshCreate, webCreate };
}

describe('a session insert', () => {
  it('stores the session for the account its admission names', async () => {
    const { client, refreshCreate, webCreate } = clientThatStores();
    const admission = admitSessionContinuation('usr_1');

    await insertRefreshSession(client, refreshRow, admission);
    await insertWebSession(client, webRow, admission);

    expect(refreshCreate).toHaveBeenCalledTimes(1);
    expect(webCreate).toHaveBeenCalledTimes(1);
  });

  it('refuses an admission minted for another account, and stores nothing', async () => {
    const { client, refreshCreate, webCreate } = clientThatStores();
    const admission = admitSessionContinuation('usr_other');

    await expect(
      insertRefreshSession(client, refreshRow, admission),
    ).rejects.toThrow('session admission belongs to another account');
    await expect(insertWebSession(client, webRow, admission)).rejects.toThrow(
      'session admission belongs to another account',
    );
    expect(refreshCreate).not.toHaveBeenCalled();
    expect(webCreate).not.toHaveBeenCalled();
  });

  // These calls stay in `bun run type-check` so each marked line must keep
  // failing to compile: a new path that stores a session cannot skip the
  // second-factor check that mints a SessionAdmission. They are never called.
  const { client } = clientThatStores();
  const invalidAttempts = [
    () =>
      // @ts-expect-error a Refresh Session insert needs a SessionAdmission
      insertRefreshSession(client, refreshRow),
    () =>
      // @ts-expect-error a Web Session insert needs a SessionAdmission
      insertWebSession(client, webRow),
    () =>
      // @ts-expect-error an empty object is not an admission
      insertRefreshSession(client, refreshRow, {}),
  ];
  void invalidAttempts;
});
