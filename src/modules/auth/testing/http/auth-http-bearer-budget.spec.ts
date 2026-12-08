import { AccountsController } from '@/modules/auth/accounts/presentation/accounts.controller';
import { seedAccount } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import {
  type LocalAuthTestContext,
  USER_ID,
  createLocalAuthTestContext,
} from '@/modules/auth/testing/local-auth.controller.spec-support';
import { verifiedUserAccessToken } from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';

const OTHER_USER_ID = 'usr_01J00000000000000000000001';
const BEARER_BUDGET = {
  scope: 'bearer_user',
  limit: 120,
  windowMs: 60_000,
} as const;

const TOKEN_ONE = 'account.one.token';
const TOKEN_TWO = 'account.two.token';

describe('Bearer budget refusal at the HTTP boundary', () => {
  let c: LocalAuthTestContext;
  let currentUserSpy: jest.SpyInstance;

  beforeAll(async () => {
    const currentUser = Reflect.get(
      AccountsController.prototype,
      'currentUser',
    );
    const handler = jest.spyOn(AccountsController.prototype, 'currentUser');
    currentUserSpy = handler;
    // Route discovery and guards must see the original decorator metadata.
    for (const key of Reflect.getMetadataKeys(currentUser)) {
      Reflect.defineMetadata(
        key,
        Reflect.getMetadata(key, currentUser),
        handler,
      );
    }
    c = await createLocalAuthTestContext({
      verify: async (token) => {
        if (token === TOKEN_ONE) {
          return verifiedUserAccessToken(USER_ID, 'jti_account_one');
        }
        if (token === TOKEN_TWO) {
          return verifiedUserAccessToken(OTHER_USER_ID, 'jti_account_two');
        }
        throw new Error('invalid token');
      },
    });
  });

  afterAll(async () => {
    await c.app.close();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    c.reset();
    seedAccount(c.state, {
      userId: USER_ID,
      email: 'one@example.com',
      username: 'account_one',
      passwordHash: '$argon2id$fake',
    });
    seedAccount(c.state, {
      userId: OTHER_USER_ID,
      email: 'two@example.com',
      username: 'account_two',
      passwordHash: '$argon2id$fake',
    });
  });

  async function exhaustBudget(userId: string): Promise<void> {
    for (let unit = 0; unit < BEARER_BUDGET.limit; unit += 1) {
      await c.limiter.consume({ ...BEARER_BUDGET, key: userId });
    }
  }

  function readProfile(token: string) {
    return c.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${token}` },
    });
  }

  it('refuses an exhausted budget before any authoritative read or handler call', async () => {
    await exhaustBudget(USER_ID);
    const statusReads = c.userAccounts.reads.status;
    const usernameReads = c.userAccounts.reads.username;
    const revocations = jest.spyOn(c.revocations, 'isRevoked');

    const response = await readProfile(TOKEN_ONE);

    expect(response.statusCode).toBe(429);
    expect(c.userAccounts.reads.status).toBe(statusReads);
    expect(c.userAccounts.reads.username).toBe(usernameReads);
    expect(revocations).not.toHaveBeenCalled();
    expect(currentUserSpy).not.toHaveBeenCalled();
    expect(c.limiter.calls).toHaveLength(BEARER_BUDGET.limit + 1);

    expect((await readProfile(TOKEN_TWO)).statusCode).toBe(200);
    expect(revocations).toHaveBeenCalledTimes(1);
    expect(currentUserSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps admitting a different account while one budget is exhausted', async () => {
    await exhaustBudget(USER_ID);

    const refused = await readProfile(TOKEN_ONE);
    const admitted = await readProfile(TOKEN_TWO);

    expect(refused.statusCode).toBe(429);
    expect(admitted.statusCode).toBe(200);
    expect(currentUserSpy).toHaveBeenCalledTimes(1);
  });

  it('restores admission when the window rolls over', async () => {
    await exhaustBudget(USER_ID);
    expect((await readProfile(TOKEN_ONE)).statusCode).toBe(429);

    c.clock.now += BEARER_BUDGET.windowMs + 1;

    expect((await readProfile(TOKEN_ONE)).statusCode).toBe(200);
  });
});
