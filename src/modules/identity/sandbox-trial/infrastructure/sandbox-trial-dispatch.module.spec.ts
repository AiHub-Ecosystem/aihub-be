import type { FactoryProvider } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { appConfig } from '@/config/runtime-configuration';
import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import {
  SANDBOX_TRIAL_DISPATCH_AUTHORIZATION,
  type TrialDispatchAuthorization,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { GuardedOperationDispatcher } from '@/modules/gateway/dispatch/application/dispatcher/guarded-operation-dispatcher';
import type { RequestFor } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import { SandboxTrialDispatchModule } from '@/modules/identity/sandbox-trial/sandbox-trial-dispatch.module';
import {
  CONTROL_PLANE_PRISMA_CLIENT,
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  type PostgresRawParameter,
} from '@/modules/persistence/persistence.module';
import { prismaFromQueryFake } from '@/modules/persistence/testing/query-fake-client';

const now = new Date();
const validKey = {
  status: 'active',
  expiresAt: new Date(now.getTime() + 3_600_000),
  organizationStatus: 'active',
  entitlements: ['writing'],
  readFromStandby: false,
};
const unauthorized = {
  code: 'UNAUTHORIZED',
  message: 'API key is invalid or expired',
  retryable: false,
};
const forbidden = {
  code: 'FORBIDDEN',
  message: 'Sandbox trial is unavailable',
  retryable: false,
};
const transitions = [
  {
    name: 'revoked',
    key: { ...validKey, status: 'revoked' },
    error: unauthorized,
  },
  {
    name: 'expired',
    key: { ...validKey, expiresAt: new Date(0) },
    error: unauthorized,
  },
  {
    name: 'suspended',
    key: { ...validKey, organizationStatus: 'suspended' },
    error: forbidden,
  },
  {
    name: 'entitlement removed',
    key: { ...validKey, entitlements: [] },
    error: forbidden,
  },
];

function authorizationProvider(): FactoryProvider<TrialDispatchAuthorization> {
  const providers: unknown = Reflect.getMetadata(
    'providers',
    SandboxTrialDispatchModule,
  );
  if (!Array.isArray(providers)) throw new Error('Missing trial providers');
  const provider = providers.find(
    (value: unknown): value is FactoryProvider<TrialDispatchAuthorization> =>
      value !== null &&
      typeof value === 'object' &&
      'provide' in value &&
      value.provide === SANDBOX_TRIAL_DISPATCH_AUTHORIZATION &&
      'useFactory' in value &&
      typeof value.useFactory === 'function',
  );
  if (provider === undefined) throw new Error('Missing trial authorization');
  return provider;
}

function context(
  options: {
    apiKeyId?: string;
    userId?: string;
    environment?: AihubEnvironment;
    organizationId?: string;
  } = {},
) {
  return createRequestContext({
    requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
    receivedAt: new Date(),
    deadlineMs: 5_000,
    organizationId: 'org_trial',
    apiKeyId: 'ak_trial',
    userId: 'user_trial',
    environment: 'sandbox' as const,
    scopes: [],
    ...options,
  });
}

async function fixture(
  tier: 'production' | 'sandbox',
  approvedMonth = now.toISOString().slice(0, 7),
) {
  const writerQuery = jest.fn(
    async (_sql: string, _values: readonly PostgresRawParameter[]) => [
      { ...validKey },
    ],
  );
  const readerQuery = jest.fn(
    async (_sql: string, _values: readonly PostgresRawParameter[]) => [
      { ...validKey },
    ],
  );
  const module = await Test.createTestingModule({
    providers: [
      {
        provide: CONTROL_PLANE_PRISMA_CLIENT,
        useValue: { prisma: prismaFromQueryFake({ query: writerQuery }) },
      },
      {
        provide: CONTROL_PLANE_READ_PRISMA_CLIENT,
        useValue: { prisma: prismaFromQueryFake({ query: readerQuery }) },
      },
      {
        provide: appConfig.KEY,
        useValue: {
          AIHUB_RUNTIME_DATABASE_SCOPE: tier,
          AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID: 'org_trial',
          AIHUB_SANDBOX_TRIAL_APPROVED_MONTH: approvedMonth,
        },
      },
      authorizationProvider(),
    ],
  }).compile();
  const authorize = module.get<TrialDispatchAuthorization>(
    SANDBOX_TRIAL_DISPATCH_AUTHORIZATION,
  );
  const send = jest.fn(async () => {
    throw new Error('Unexpected downstream send');
  });
  const release = jest.fn(async () => undefined);
  const recordOutcome = jest.fn(async () => undefined);
  const dispatcher = new GuardedOperationDispatcher(
    {
      prepare: async () => ({ send }),
      isUndelivered: () => true,
      isRetryablePreSendConnectionFailure: () => false,
    },
    { beginAttempt: async () => 'attempt_trial', recordOutcome },
    new SandboxAdmission(
      { reserve: async () => true, release, allowanceFor: async () => null },
      jest.fn(),
    ),
    {
      deadlineMsRemaining: jest.fn(),
      cancelledByDeadline: jest.fn(),
      downstreamRetryEvent: jest.fn(),
    },
    jest.fn(),
    new DispatchAttemptPolicy(undefined, () => false),
    authorize,
    { isSuspended: async () => false },
    jest.fn(),
    { hasActiveSignal: () => false },
    () => undefined,
  );
  return {
    module,
    authorize,
    writerQuery,
    readerQuery,
    send,
    release,
    recordOutcome,
    dispatch: () =>
      dispatcher.dispatch(
        'writing.task1.grade',
        {} as RequestFor<'writing.task1.grade'>,
        context(),
      ),
  };
}

describe('Sandbox trial dispatch source of truth', () => {
  for (const tier of ['production', 'sandbox'] as const) {
    for (const transition of transitions) {
      it(`${tier} refuses ${transition.name} with a stale read snapshot`, async () => {
        const setup = await fixture(tier);
        try {
          await expect(setup.authorize(context())).resolves.toBeUndefined();
          setup.writerQuery.mockResolvedValue([transition.key]);
          if (tier === 'sandbox') {
            setup.readerQuery.mockResolvedValue([
              { ...validKey, readFromStandby: true },
            ]);
          }
          await expect(setup.dispatch()).rejects.toMatchObject(
            tier === 'production' ? transition.error : unauthorized,
          );
          expect(setup.send).not.toHaveBeenCalled();
          expect(setup.recordOutcome).toHaveBeenCalledWith(
            'org_trial',
            'attempt_trial',
            'not_dispatched',
          );
          expect(setup.release).toHaveBeenCalledWith(
            'org_trial',
            context().requestId,
          );
          const unusedQuery =
            tier === 'production' ? setup.readerQuery : setup.writerQuery;
          expect(unusedQuery).not.toHaveBeenCalled();
        } finally {
          await setup.module.close();
        }
      });
    }
  }

  it('binds the exact key, Organization, End-User and trial scope in a primary-checked query', async () => {
    const setup = await fixture('production');
    try {
      await setup.authorize(context());
      expect(setup.writerQuery).toHaveBeenCalledWith(
        expect.stringContaining('pg_is_in_recovery()'),
        ['ak_trial', 'org_trial', 'user_trial', 'trial.restricted'],
        expect.objectContaining({
          status: 'pg/text@1',
          expiresAt: {
            codecId: 'pg/timestamptz-date@1',
            nullable: true,
          },
          organizationStatus: 'pg/text@1',
          entitlements: 'pg/jsonb@1',
          readFromStandby: 'pg/bool@1',
        }),
      );
      expect(
        setup.authorize(context({ environment: 'production' as const })),
      ).toBeUndefined();
      expect(
        setup.authorize(context({ organizationId: 'org_other' })),
      ).toBeUndefined();
      expect(setup.writerQuery).toHaveBeenCalledTimes(1);
    } finally {
      await setup.module.close();
    }
  });

  it('fails closed without replica fallback when the writer is unavailable', async () => {
    const setup = await fixture('production');
    try {
      setup.writerQuery.mockRejectedValue(
        Object.assign(new Error('connection refused'), {
          code: 'P1001',
        }),
      );
      await expect(setup.dispatch()).rejects.toMatchObject({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Database temporarily unavailable',
        retryable: true,
      });
      expect(setup.send).not.toHaveBeenCalled();
      expect(setup.readerQuery).not.toHaveBeenCalled();
    } finally {
      await setup.module.close();
    }
  });

  it('keeps approved-month and missing-key refusals generic', async () => {
    const setup = await fixture('production', '2000-01');
    try {
      await expect(setup.dispatch()).rejects.toMatchObject(forbidden);
      setup.writerQuery.mockResolvedValue([]);
      await expect(setup.dispatch()).rejects.toMatchObject(unauthorized);
      expect(setup.send).not.toHaveBeenCalled();
    } finally {
      await setup.module.close();
    }
  });
});
