import {
  EMAIL,
  USER_ID,
  localAuth,
  seedActiveAccount,
} from '@/modules/auth/testing/local-credentials.spec-support';
import { PasswordChangeService } from './password-change.service';

const IP = '2001:db8:1234:5678::abcd';
const GROUP = '2001:db8:1234:5678::';

describe('Auth caller-group keys at the rate-limiter port', () => {
  it('shares the authentication email key across register, resend and recovery', async () => {
    const { registration, recovery, limiter } = localAuth();
    await registration.register(
      { email: EMAIL, username: 'person_01', password: 'exact password' },
      IP,
    );
    await registration.resend(' Person@Example.com ', '2001:db8:1234:5678::2');
    await recovery.forgotPassword(
      { email: ' Person@Example.com ' },
      '2001:db8:1234:5678::3',
    );

    expect(limiter.calls).toHaveLength(7);
    expect(
      limiter.calls
        .filter(({ scope }) => scope === 'auth_email_request')
        .map(({ key }) => key),
    ).toEqual([
      '["2001:db8:1234:5678::","person@example.com"]',
      '["2001:db8:1234:5678::","person@example.com"]',
      '["2001:db8:1234:5678::","person@example.com"]',
    ]);
    expect(limiter.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: 'register_ip', key: GROUP }),
        expect.objectContaining({ scope: 'resend_ip', key: GROUP }),
        expect.objectContaining({ scope: 'forgot_ip', key: GROUP }),
      ]),
    );
  });

  it('groups verification, reset and refresh failures without changing token keys', async () => {
    const { registration, recovery, sessions, limiter } = localAuth();
    await expect(registration.verify('bad-token', IP)).rejects.toMatchObject({
      code: 'AUTH_VERIFICATION_TOKEN_INVALID',
    });
    await expect(
      recovery.resetPassword(
        { token: 'bad-token', password: 'new password that works' },
        IP,
      ),
    ).rejects.toMatchObject({ code: 'AUTH_PASSWORD_RESET_TOKEN_INVALID' });
    await expect(sessions.refresh('bad-token', IP)).rejects.toMatchObject({
      code: 'AUTH_REFRESH_TOKEN_INVALID',
    });

    expect(limiter.calls).toHaveLength(5);
    expect(limiter.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: 'verify_ip', key: GROUP }),
        expect.objectContaining({ scope: 'reset_ip', key: GROUP }),
        expect.objectContaining({
          scope: 'reset_token',
          key: 'reset-hash:bad-token',
        }),
        expect.objectContaining({ scope: 'refresh_ip', key: GROUP }),
        expect.objectContaining({
          scope: 'refresh_token',
          key: 'hash:bad-token',
        }),
      ]),
    );
  });

  it('uses the login caller group for a failed password change', async () => {
    const context = localAuth();
    seedActiveAccount(context.state);
    context.hasher.result = false;
    const change = new PasswordChangeService(
      context.userAccounts,
      context.hasher,
      context.limiter,
      {
        changePassword: async () => {
          throw new Error('must not write after failed proof');
        },
      },
      context.clock,
    );
    await expect(
      change.change({
        userId: USER_ID,
        session: { kind: 'refresh', id: 'rfs_test' },
        currentPassword: 'wrong password',
        newPassword: 'new password that works',
        ip: IP,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    expect(context.limiter.calls).toHaveLength(4);
    expect(context.limiter.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: 'login_ip', key: GROUP }),
        expect.objectContaining({
          scope: 'auth_argon2_prefix',
          key: '2001:db8:1234::',
        }),
        expect.objectContaining({
          scope: 'login_email',
          key: '["2001:db8:1234:5678::","person@example.com"]',
        }),
        expect.objectContaining({
          scope: 'login_account',
          key: 'person@example.com',
        }),
      ]),
    );
  });
});
