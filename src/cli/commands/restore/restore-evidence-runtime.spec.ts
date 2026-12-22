import { restoreSandboxBudgetSettings } from './restore-evidence-runtime';

it('uses the configured Sandbox limits and trial approval', () => {
  expect(
    restoreSandboxBudgetSettings({
      NODE_ENV: 'test',
      AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
      AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
      AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
      AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
      AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
      AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT: '800',
      AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT: '12',
      AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE: '150',
      AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID: 'org_trial',
      AIHUB_SANDBOX_TRIAL_APPROVED_MONTH: '2026-12',
    }),
  ).toEqual({
    trial: { organizationId: 'org_trial', approvedMonth: '2026-12' },
    budget: {
      accountMonthlyLimit: 12,
      environmentMonthlyLimit: 800,
      standingMonthlyReserve: 150,
    },
  });
});
