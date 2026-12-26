import { getMetrics } from '@/common/observability/metrics/metrics';
import { LOCAL_SESSION } from '@/modules/auth/local-credentials/application/sessions/local-session.port';
import type { LegalDocumentVersions } from '@/modules/auth/public/legal-acceptance';
import {
  EMAIL,
  USER_ID,
  createLocalAuthTestSuite,
} from '@/modules/auth/testing/local-auth.controller.spec-support';

const INITIAL: LegalDocumentVersions = {
  termsOfService: '2026-01-01-dev',
  privacyPolicy: '2026-01-01-dev',
};

describe('legal acceptance over Auth HTTP', () => {
  const suite = createLocalAuthTestSuite();

  beforeEach(() => configureVersions(INITIAL));

  function configureVersions(versions: LegalDocumentVersions): void {
    const service = suite.context.app.get(LOCAL_SESSION) as unknown as {
      legalDocumentVersions: LegalDocumentVersions;
    };
    service.legalDocumentVersions = versions;
  }

  function count(metrics: string, route: string): number {
    return Number(
      metrics.match(
        new RegExp(
          `aihub_legal_acceptance_omitted_total\\{route="${route}"\\} ([0-9.]+)`,
        ),
      )?.[1] ?? 0,
    );
  }

  function register(path: '/v1' | '/v2', legalAcceptance?: object) {
    return suite.context.app.inject({
      method: 'POST',
      url: `${path}/auth/register`,
      payload: {
        email: EMAIL,
        username: 'person_01',
        password: 'long enough password',
        ...(legalAcceptance === undefined
          ? {}
          : { legal_acceptance: legalAcceptance }),
      },
    });
  }

  function current(path: '/v1' | '/v2') {
    return suite.context.app.inject({
      method: 'GET',
      url: `${path}/me`,
      headers: { authorization: 'Bearer valid.user.access' },
    });
  }

  function accept(path: '/v1' | '/v2', payload: object) {
    return suite.context.app.inject({
      method: 'POST',
      url: `${path}/me/legal-acceptances`,
      headers: { authorization: 'Bearer valid.user.access' },
      payload,
    });
  }

  it.each(['/v1', '/v2'] as const)(
    '%s registration persists both matching account-scoped versions',
    async (path) => {
      const response = await register(path, {
        terms_of_service_version: INITIAL.termsOfService,
        privacy_policy_version: INITIAL.privacyPolicy,
      });
      expect(response.statusCode).toBe(201);
      const rows = suite.context.state.legalAcceptances;
      expect(
        rows.map(({ scope, documentKind, documentVersion }) => ({
          scope,
          documentKind,
          documentVersion,
        })),
      ).toEqual([
        {
          scope: 'account',
          documentKind: 'terms_of_service',
          documentVersion: INITIAL.termsOfService,
        },
        {
          scope: 'account',
          documentKind: 'privacy_policy',
          documentVersion: INITIAL.privacyPolicy,
        },
      ]);
      expect(
        rows.every((row) => row.userAccountId === rows[0]?.userAccountId),
      ).toBe(true);
    },
  );

  it.each(['/v1', '/v2'] as const)(
    '%s rejects stale registration terms before spending registration resources',
    async (path) => {
      const registerAccount = jest.spyOn(
        suite.context.userAccounts,
        'register',
      );
      const response = await register(path, {
        terms_of_service_version: 'stale',
        privacy_policy_version: INITIAL.privacyPolicy,
      });
      expect(response.statusCode).toBe(409);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'LEGAL_ACCEPTANCE_REQUIRED' },
      });
      expect(suite.context.registrationAttempts.count).not.toHaveBeenCalled();
      expect(suite.context.limiter.calls).toHaveLength(0);
      expect(suite.context.hasher.hashCalls).toHaveLength(0);
      expect(registerAccount).not.toHaveBeenCalled();
    },
  );

  it.each(['/v1', '/v2'] as const)(
    '%s temporarily permits omitted registration acceptance and counts omission',
    async (path) => {
      const before = count(await getMetrics(), 'auth_register');
      const response = await register(path);
      expect(response.statusCode).toBe(201);
      expect(suite.context.state.legalAcceptances).toHaveLength(0);
      expect(count(await getMetrics(), 'auth_register')).toBe(before + 1);
    },
  );

  it.each(['/v1', '/v2'] as const)(
    '%s current-user status handles missing, bumped, and rolled-back versions',
    async (path) => {
      suite.seedActiveAccount();
      const legacy = await current(path);
      expect(legacy.json<unknown>()).toMatchObject({
        data: {
          legal_acceptance: {
            accepted: { terms_of_service: null, privacy_policy: null },
            requires_acceptance: true,
          },
        },
      });

      const firstAcceptance = await accept(path, {
        terms_of_service_version: INITIAL.termsOfService,
        privacy_policy_version: INITIAL.privacyPolicy,
      });
      expect(firstAcceptance.statusCode).toBe(200);
      configureVersions({
        termsOfService: '2027-01-01',
        privacyPolicy: '2027-01-01',
      });
      expect((await current(path)).json<unknown>()).toMatchObject({
        data: { legal_acceptance: { requires_acceptance: true } },
      });

      const secondAcceptance = await accept(path, {
        terms_of_service_version: '2027-01-01',
        privacy_policy_version: '2027-01-01',
      });
      expect(secondAcceptance.statusCode).toBe(200);
      configureVersions(INITIAL);
      expect((await current(path)).json<unknown>()).toMatchObject({
        data: {
          legal_acceptance: {
            current: {
              terms_of_service: INITIAL.termsOfService,
              privacy_policy: INITIAL.privacyPolicy,
            },
            accepted: {
              terms_of_service: '2027-01-01',
              privacy_policy: '2027-01-01',
            },
            requires_acceptance: false,
          },
        },
      });
      expect(suite.context.state.legalAcceptances).toHaveLength(4);
      expect(
        suite.context.state.legalAcceptances.every(
          (row) => row.userAccountId === USER_ID,
        ),
      ).toBe(true);
    },
  );

  it.each(['/v1', '/v2'] as const)(
    '%s acceptance handles partial and full requests, rejects empty or stale atomically, and preserves first acceptance time',
    async (path) => {
      suite.seedActiveAccount();
      expect((await accept(path, {})).statusCode).toBe(400);
      const one = await accept(path, {
        terms_of_service_version: INITIAL.termsOfService,
      });
      expect(one.statusCode).toBe(200);
      expect(one.json<unknown>()).toMatchObject({
        data: {
          legal_acceptance: {
            accepted: { terms_of_service: INITIAL.termsOfService },
          },
        },
      });
      const acceptedAt = suite.context.state.legalAcceptances[0]?.acceptedAt;
      const stale = await accept(path, {
        terms_of_service_version: INITIAL.termsOfService,
        privacy_policy_version: 'stale',
      });
      expect(stale.statusCode).toBe(409);
      expect(suite.context.state.legalAcceptances).toHaveLength(1);
      const both = await accept(path, {
        privacy_policy_version: INITIAL.privacyPolicy,
      });
      expect(both.statusCode).toBe(200);
      const repeated = await accept(path, {
        terms_of_service_version: INITIAL.termsOfService,
      });
      expect(repeated.statusCode).toBe(200);
      expect(suite.context.state.legalAcceptances).toHaveLength(2);
      expect(suite.context.state.legalAcceptances[0]?.acceptedAt).toBe(
        acceptedAt,
      );
    },
  );

  it.each(['/v1', '/v2'] as const)(
    '%s returns 401 when account status changes after guard authorization and before the locked recheck',
    async (path) => {
      suite.seedActiveAccount();
      const account = suite.context.state.accounts.get(USER_ID);
      if (account === undefined) throw new Error('expected seeded account');
      const record = suite.context.userAccounts.recordLegalAcceptances.bind(
        suite.context.userAccounts,
      );
      const recheck = jest
        .spyOn(suite.context.userAccounts, 'recordLegalAcceptances')
        .mockImplementation(async (...args) => {
          account.status = 'disabled';
          return record(...args);
        });
      try {
        const response = await accept(path, {
          terms_of_service_version: INITIAL.termsOfService,
        });
        expect(response.statusCode).toBe(401);
        expect(response.json<unknown>()).toMatchObject({
          error: { code: 'AUTH_USER_ACCESS_TOKEN_INVALID' },
        });
        expect(recheck).toHaveBeenCalledTimes(1);
        expect(suite.context.state.legalAcceptances).toHaveLength(0);
      } finally {
        recheck.mockRestore();
      }
    },
  );
});
