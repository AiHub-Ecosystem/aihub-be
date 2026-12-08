import { Logger } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';

import { waitForBackgroundWork } from '@/common/http/runtime/background-work-tracker';
import { AccountClosureSoleOwnerErrorSchema } from '@/contracts/auth/account-closure';
import type { CloseOwnAccountTransactionResult } from '@/modules/auth/accounts/application/close-own-account.port';
import type { UserAccountErasureResult } from '@/modules/auth/shared/application/user-account-erasure.port';
import { seedAccount } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import {
  EMAIL,
  type LocalAuthTestContext,
  USER_ID,
  createLocalAuthTestContext,
} from '@/modules/auth/testing/local-auth.controller.spec-support';
import { verifiedUserAccessToken } from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';

const SECRET = 'test-bff-client-secret';
const ORGANIZATION = { id: 'org_blocking', name: 'Example Organization' };
const ERASED_STORES = {
  avatar: 'erased',
  user_accounts: 'erased',
  auth_identities: 'erased',
  email_delivery_requests: 'already absent',
  organization_audit_labels: 'already absent',
  organization_invitations: 'already absent',
  user_mfa_factors: 'already absent',
  user_mfa_recovery_codes: 'already absent',
  refresh_tokens: 'erased',
  web_sessions: 'erased',
  email_verification_tokens: 'already absent',
  password_reset_tokens: 'already absent',
} as const;

describe('Account closure over HTTP', () => {
  let context: LocalAuthTestContext;
  let closure: CloseOwnAccountTransactionResult;
  let liveSession: boolean;
  let erase: () => Promise<UserAccountErasureResult>;

  beforeAll(async () => {
    context = await createLocalAuthTestContext(
      {
        verify: async (token) => {
          const [userId = USER_ID, kind] = token.split('.');
          return {
            ...verifiedUserAccessToken(userId, 'token-id', {
              kind: kind === 'refresh' ? 'refresh' : 'web',
              id: 'session-id',
            }),
            jkt: 'verified-key',
          };
        },
      },
      undefined,
      undefined,
      SECRET,
      undefined,
      { mode: 'verify', verifier: { verify: async () => undefined } },
      {
        store: {
          hasLiveSession: async () => liveSession,
          close: async () => closure,
        },
        erase: () => erase(),
      },
    );
  });

  afterAll(async () => context.app.close());

  beforeEach(() => {
    context.reset();
    seedAccount(context.state, {
      userId: USER_ID,
      email: EMAIL,
      username: 'account_owner',
      passwordHash: '$argon2id$fake',
    });
    closure = { kind: 'closed' };
    liveSession = true;
    erase = async () => ({ kind: 'not_found' });
  });

  function close(
    input: {
      readonly secret?: string;
      readonly scheme?: string;
      readonly token?: string;
      readonly ip?: string;
      readonly code?: string;
    } = {},
  ) {
    return context.app.inject({
      method: 'POST',
      url: '/v1/auth/close-account',
      headers: {
        'x-aihub-client-secret': input.secret ?? SECRET,
        'x-aihub-end-user-ip': input.ip ?? '203.0.113.7',
        authorization: `${input.scheme ?? 'DPoP'} ${input.token ?? `${USER_ID}.web.token`}`,
        dpop: 'test-proof',
      },
      payload: {
        current_password: 'current password',
        ...(input.code === undefined ? {} : { mfa_code: input.code }),
      },
    });
  }

  it('requires a trusted BFF and a DPoP User Access JWT from a Web Session', async () => {
    expect((await close({ secret: 'wrong' })).statusCode).toBe(401);
    expect((await close({ scheme: 'Bearer' })).statusCode).toBe(401);
    expect(
      (await close({ token: `${USER_ID}.refresh.token` })).statusCode,
    ).toBe(401);
  });

  it('returns a generic refusal for incorrect password or missing or incorrect MFA proof', async () => {
    context.hasher.result = false;
    const password = await close();
    context.hasher.result = true;
    context.mfa.loginResult = { kind: 'required' };
    const missingMfa = await close();
    context.mfa.loginResult = { kind: 'invalid' };
    const mfa = await close({ code: 'incorrect' });

    for (const reply of [password, missingMfa, mfa]) {
      expect(reply.statusCode).toBe(401);
      expect(reply.json()).toMatchObject({
        error: {
          code: 'AUTH_CREDENTIALS_INVALID',
          message: 'Password or second factor is invalid',
        },
      });
    }
  });

  it('refuses an inactive Web Session before checking proof', async () => {
    liveSession = false;
    context.hasher.result = false;
    const reply = await close();

    expect(reply.statusCode).toBe(401);
    expect(reply.json()).toMatchObject({
      error: { code: 'AUTH_USER_ACCESS_TOKEN_INVALID' },
    });
    expect(
      context.limiter.calls.some(({ scope }) =>
        scope.startsWith('account_closure_'),
      ),
    ).toBe(false);
  });

  it.each([
    ['TOTP', { kind: 'totp', factorId: 'mfa_factor', step: 1 }],
    ['Recovery Code', { kind: 'recovery', codeHash: 'unused-code-hash' }],
  ] as const)('accepts a valid %s as closure proof', async (_type, proof) => {
    context.mfa.loginResult = { kind: 'proved', proof };
    const response = await close({ code: 'valid-proof' });

    expect(response.statusCode).toBe(202);
  });

  it('uses an account failure budget across different caller addresses', async () => {
    context.hasher.result = false;
    for (let index = 1; index <= 5; index += 1) {
      expect((await close({ ip: `203.0.113.${index}` })).statusCode).toBe(401);
    }
    context.hasher.result = true;
    const blocked = await close({ ip: '198.51.100.7' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('counts trusted IPv6 caller groups across different User Accounts', async () => {
    context.hasher.result = false;
    for (let account = 1; account <= 4; account += 1) {
      const id = `usr_test_closure_${account}`;
      seedAccount(context.state, {
        userId: id,
        email: `closure${account}@example.com`,
        username: `closure_${account}`,
        passwordHash: '$argon2id$fake',
      });
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        expect(
          (
            await close({
              token: `${id}.web.token`,
              ip: `2001:db8:10:1::${account}${attempt}`,
            })
          ).statusCode,
        ).toBe(401);
      }
    }
    context.hasher.result = true;
    const blocked = await close({ ip: '2001:db8:10:1::ffff' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('returns the public IDs and names of every blocking Organization', async () => {
    closure = {
      kind: 'sole_owner',
      organizations: [
        ORGANIZATION,
        { id: 'org_second', name: 'Second Organization' },
      ],
    };

    const reply = await close();

    expect(reply.statusCode).toBe(409);
    expect(Value.Check(AccountClosureSoleOwnerErrorSchema, reply.json())).toBe(
      true,
    );
    expect(reply.json()).toMatchObject({
      error: { details: { organizations: closure.organizations } },
    });
  });

  it('uses distinct success status codes for confirmed and incomplete erasure', async () => {
    erase = async () => ({ kind: 'erased', stores: ERASED_STORES });
    const done = await close();
    expect(done.statusCode).toBe(204);
    expect(done.body).toBe('');
    expect(done.headers['cache-control']).toBe('no-store');

    erase = async () => ({
      kind: 'incomplete',
      stores: { ...ERASED_STORES, avatar: 'in progress' },
    });
    const pending = await close();
    expect(pending.statusCode).toBe(202);
    expect(pending.body).toBe('');
    expect(pending.headers['cache-control']).toBe('no-store');
  });

  it.each(['incomplete', 'rejected'] as const)(
    'reports a late %s erasure after returning 202',
    async (outcome) => {
      const began = Promise.withResolvers<void>();
      const deferred = Promise.withResolvers<UserAccountErasureResult>();
      const stores = { ...ERASED_STORES, auth_identities: 'failed' } as const;
      const warn = jest.spyOn(Logger.prototype, 'warn');
      erase = () => {
        began.resolve();
        return deferred.promise;
      };
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const response = close();
        await began.promise;
        await jest.advanceTimersByTimeAsync(45_000);
        expect((await response).statusCode).toBe(202);
        expect(warn.mock.calls).toHaveLength(1);

        if (outcome === 'incomplete')
          deferred.resolve({ kind: outcome, stores });
        else deferred.reject(new Error('private erasure error'));
        await waitForBackgroundWork(1_000);

        const [initial, final] = warn.mock.calls.map(
          ([message]: unknown[]) => message,
        );
        const requestId: unknown = Reflect.get(Object(initial), 'request_id');
        expect(typeof requestId).toBe('string');
        expect(initial).toMatchObject({
          user_account_id: USER_ID,
          outcome: 'in_progress',
        });
        expect(final).toEqual({
          event: 'account_erasure_incomplete',
          user_account_id: USER_ID,
          request_id: requestId,
          ...(outcome === 'incomplete'
            ? { outcome, stores }
            : { outcome: 'unavailable' }),
        });
      } finally {
        deferred.resolve({ kind: 'erased', stores: ERASED_STORES });
        jest.useRealTimers();
        warn.mockRestore();
      }
    },
  );
});
