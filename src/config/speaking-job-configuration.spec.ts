import { loadRuntimeConfiguration } from './runtime-configuration';

const environment = {
  NODE_ENV: 'test',
  AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
  AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
  AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
  AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
  AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
};

it.each(['production', 'sandbox'])(
  'provides the approved initial Speaking job bounds in %s',
  (scope) => {
    expect(
      loadRuntimeConfiguration({
        ...environment,
        AIHUB_RUNTIME_DATABASE_SCOPE: scope,
      }),
    ).toMatchObject({
      AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT: 6,
      AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT: 12,
      AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS: 300,
    });
  },
);

it('accepts independently calibrated bounds, including zero to stop new admissions', () => {
  expect(
    loadRuntimeConfiguration({
      ...environment,
      AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT: '0',
      AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT: '8',
      AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS: '450',
    }),
  ).toMatchObject({
    AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT: 0,
    AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT: 8,
    AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS: 450,
  });
});

it.each([
  'AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT',
  'AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT',
  'AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS',
])('validates %s as a bounded integer', (name) => {
  for (const value of ['-1', '1.5', 'NaN', 'Infinity', '2147483648']) {
    expect(() =>
      loadRuntimeConfiguration({ ...environment, [name]: value }),
    ).toThrow(name);
  }
});

it('requires a positive duration estimate', () => {
  expect(() =>
    loadRuntimeConfiguration({
      ...environment,
      AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS: '0',
    }),
  ).toThrow('AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS');
});
