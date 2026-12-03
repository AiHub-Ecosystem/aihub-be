import { loadRuntimeConfiguration } from './runtime-configuration';

const environment = {
  NODE_ENV: 'test',
  AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
  AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
  AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
  AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
  AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
};

it('provides approved Sandbox budget and concurrency defaults', () => {
  expect(loadRuntimeConfiguration(environment)).toMatchObject({
    AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT: 500,
    AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT: 10,
    AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE: 100,
    AIHUB_SANDBOX_ORGANIZATION_MAX_CONCURRENT: 1,
    AIHUB_SANDBOX_ENVIRONMENT_MAX_CONCURRENT: 10,
  });
});

it('accepts configured Sandbox limits', () => {
  expect(
    loadRuntimeConfiguration({
      ...environment,
      AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT: '800',
      AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT: '12',
      AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE: '150',
      AIHUB_SANDBOX_ORGANIZATION_MAX_CONCURRENT: '2',
      AIHUB_SANDBOX_ENVIRONMENT_MAX_CONCURRENT: '15',
    }),
  ).toMatchObject({
    AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT: 800,
    AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT: 12,
    AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE: 150,
    AIHUB_SANDBOX_ORGANIZATION_MAX_CONCURRENT: 2,
    AIHUB_SANDBOX_ENVIRONMENT_MAX_CONCURRENT: 15,
  });
});

it.each(['0', '-1', '1.5', 'unavailable'])(
  'rejects invalid account caps (%s)',
  (value) => {
    expect(() =>
      loadRuntimeConfiguration({
        ...environment,
        AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT: value,
      }),
    ).toThrow('AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT');
  },
);

it.each(['500', '501'])(
  'rejects a reserve that leaves no customer pool (%s)',
  (value) => {
    expect(() =>
      loadRuntimeConfiguration({
        ...environment,
        AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE: value,
      }),
    ).toThrow('AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE');
  },
);
