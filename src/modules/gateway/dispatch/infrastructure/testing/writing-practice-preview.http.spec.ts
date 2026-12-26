import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { MockAgent } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { generateRequestId } from '@/common/request-context/request-id';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import { SANDBOX_DISPATCH_BUDGET } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { WRITING_PRACTICE_ROUTING } from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { IDEMPOTENCY_REPOSITORY } from '@/modules/idempotency/application/idempotency-repository.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import { WRITING_PRACTICE_EXERCISE_REPOSITORY } from '@/modules/writing/grading/application/writing-practice-exercise.port';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '../../../../../../test/support/gateway/cross-module-identity';
import { registerTestHttpApplication } from '../../../../../../test/support/http/register-test-http-application';
import { overrideOpenEndUserErasureFence } from '../../../../../../test/support/privacy/end-user-erasure-fence.testing';
import { useTestRuntimeConfiguration } from '../../../../../../test/support/runtime/test-runtime-configuration';
import { fakeWritingPracticeRouting } from './writing-practice-routing.fake';

const session = '11111111-1111-4111-8111-111111111111';
const operation = 'writing.v2.practice-sessions.micro-exercises.create';
const organizationId = 'org_wispace_qa';
const sandboxKey = 'aihub_sandbox_wispace_fixture';

const authenticator: ApiKeyAuthenticatorPort = {
  async authenticate({ environment, value }) {
    if (environment !== 'sandbox' || value !== sandboxKey) {
      throw new AppError({
        code: 'UNAUTHORIZED',
        message: 'Unauthorized',
        retryable: false,
      });
    }
    return {
      organizationId,
      apiKeyId: 'ak_wispace_fixture',
      environment,
      scopes: ['writing.exercise'],
      rateLimitRpm: 5,
      maxConcurrent: 1,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
      allowedEnvironments: ['sandbox'],
    };
  },
  authenticateByHash: async () => {
    throw new Error('authenticateByHash is not used in this spec');
  },
};

const identities: UserIdentityResolverPort = {
  async resolve({ organizationId: owner, value, generate }) {
    return {
      organizationId: owner,
      userId: value ?? generate(),
      mode: 'declared_id',
      scopes: [],
    };
  },
};

describe('Wispace Sandbox practice session HTTP pilot', () => {
  it.each([
    [
      'dedicated',
      'https://writing-dev.test',
      'writing-preview-http-fixture',
      false,
    ],
    [
      'shared',
      'https://dev-api-ielts-writing.aihubproduction.com',
      'writing-standard-http-fixture',
      true,
    ],
  ] as const)(
    'reopens a Writing dev exercise with the %s credential',
    async (_mode, devOrigin, devCredential, useStandardToken) => {
      const agent = new MockAgent();
      agent.disableNetConnect();
      const temp = resolve('temp');
      mkdirSync(temp, { recursive: true });
      const directory = mkdtempSync(join(temp, 'writing-preview-http-'));
      const credentialFile = join(directory, 'credential');
      if (!useStandardToken) writeFileSync(credentialFile, devCredential);
      let app: NestFastifyApplication | undefined;

      try {
        const config = useTestRuntimeConfiguration({
          AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
          AIHUB_SANDBOX_HOST: 'sandbox.test',
          AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID: 'org_previous_pilot',
          AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS: `org_partner_qa,${organizationId}`,
          AIHUB_SANDBOX_WRITING_PRACTICE_URL: devOrigin,
          AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE: credentialFile,
          AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN:
            String(useStandardToken),
          DOWNSTREAM_AI_WRITING_TOKEN: 'writing-standard-http-fixture',
          DOWNSTREAM_AI_WRITING_URL: 'https://writing.test',
        });
        const metricLabel =
          'aihub_downstream_credential_failures_total{operation="' +
          operation +
          '",downstream="ai-writing-practice-preview"} ';
        const metricsBefore = (await getMetrics())
          .split('\n')
          .find((line) => line.startsWith(metricLabel));
        const countBefore = Number(
          metricsBefore?.slice(metricLabel.length) ?? 0,
        );
        const reserve = jest.fn(async () => true);
        const routing = fakeWritingPracticeRouting();
        const moduleRef = await overrideOpenEndUserErasureFence(
          Test.createTestingModule({
            imports: [AppModule],
          }),
        )
          .overrideProvider(API_KEY_AUTHENTICATOR)
          .useValue(authenticator)
          .overrideProvider(USER_IDENTITY_RESOLVER)
          .useValue(identities)
          .overrideProvider(GRADED_ADMISSION)
          .useValue({ consume: async () => ({ stage: 'admitted' }) })
          .overrideProvider(CONCURRENCY_LIMITER)
          .useValue({
            acquire: async () => ({
              allowed: true,
              lease: { release: async () => undefined },
            }),
          })
          .overrideProvider(SANDBOX_DISPATCH_BUDGET)
          .useValue({ reserve, release: async () => undefined })
          .overrideProvider(DISPATCH_ATTEMPT_RECORD)
          .useValue(noOpDispatchAttemptRecord)
          .overrideProvider(IDEMPOTENCY_REPOSITORY)
          .useValue(new InMemoryIdempotencyRepository())
          .overrideProvider(WRITING_PRACTICE_EXERCISE_REPOSITORY)
          .useValue(new InMemoryWritingPracticeExerciseRepository())
          .overrideProvider(WRITING_PRACTICE_ROUTING)
          .useValue(routing)
          .overrideProvider(DownstreamHttpClient)
          .useValue(
            new DownstreamHttpClient(
              {
                'ai-writing': config.DOWNSTREAM_AI_WRITING_URL ?? '',
                'ai-writing-practice-preview':
                  config.AIHUB_SANDBOX_WRITING_PRACTICE_URL ?? '',
              },
              agent,
            ),
          )
          .compile();

        app = moduleRef.createNestApplication<NestFastifyApplication>(
          new FastifyAdapter({ genReqId: () => generateRequestId() }),
        );
        registerTestHttpApplication(app);
        const fastify = app.getHttpAdapter().getInstance();
        await app.init();
        await fastify.ready();

        const request = {
          method: 'POST',
          url:
            '/v2/ielts/writing/practice-sessions/' +
            session +
            '/micro-exercises',
          headers: {
            host: 'sandbox.test',
            'x-user-identity': 'qa_learner',
          },
        } as const;
        const payload = {
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        };
        const noKey = await app.inject({
          ...request,
          payload: { ...payload, exercise_index: 1 },
        });
        expect(noKey.statusCode).toBe(401);

        const captured = fixtureJson(
          'ai-writing',
          'micro-session-v3-gap-filling.response.json',
        );
        if (!isRecord(captured)) throw new Error('Missing Writing v3 fixture');
        const targets = [
          [1, 'choose_from_list', 'micro-choose_from_list.response.json'],
          [3, 'short_writing', 'micro-short_writing.response.json'],
          [2, 'gap_filling', 'micro-session-v3-gap-filling.response.json'],
          [2, 'gap_filling', 'micro-session-v3-gap-filling.response.json'],
          [4, 'gap_filling', 'micro-session-v3-gap-filling.response.json'],
        ] as const;
        const extendedPlan = [
          'choose_from_list',
          'gap_filling',
          'short_writing',
          'gap_filling',
        ];
        const providerSessions = new Set<string>();
        const data: unknown[] = [];
        const upstream = agent.get(devOrigin);
        for (const [attempt, [index, type, file]] of targets.entries()) {
          const exercise = fixtureJson('ai-writing', file);
          if (!isRecord(exercise))
            throw new Error('Missing Writing exercise fixture');
          const expectedPlan =
            index === 4 ? extendedPlan : captured['planned_types'];

          upstream
            .intercept({
              method: 'POST',
              path: '/v3/create-micro-exercise',
              headers: { authorization: 'Bearer ' + devCredential },
              body: (body) => {
                const input: unknown = JSON.parse(body);
                if (!isRecord(input) || input['exercise_index'] !== index)
                  return false;
                const providerSession = input['session_id'];
                if (
                  typeof providerSession !== 'string' ||
                  providerSession === session
                )
                  return false;
                providerSessions.add(providerSession);
                return true;
              },
            })
            .reply(200, {
              ...captured,
              data: exercise['data'],
              planned_types: expectedPlan,
            });

          const response = await app.inject({
            ...request,
            headers: {
              ...request.headers,
              'x-api-key': sandboxKey,
              'idempotency-key': 'wispace-qa-' + attempt,
            },
            payload: { ...payload, exercise_index: index },
          });
          expect(response.statusCode).toBe(200);
          expect(response.headers['idempotent-replay']).toBeUndefined();
          const result = response.json<{ data: unknown }>().data;
          expect(result).toMatchObject({
            meta: { type },
            planned_types: expectedPlan,
          });
          data.push(result);
        }
        expect(data[3]).toEqual(data[2]);
        expect(providerSessions.size).toBe(1);
        expect(reserve).toHaveBeenCalledTimes(5);

        upstream
          .intercept({
            method: 'POST',
            path: '/v3/create-micro-exercise',
            headers: { authorization: 'Bearer ' + devCredential },
          })
          .reply(401, {});
        const refusal = await app.inject({
          ...request,
          headers: {
            ...request.headers,
            'x-api-key': sandboxKey,
            'idempotency-key': 'wispace-qa-provider-refusal',
          },
          payload: { ...payload, exercise_index: 4 },
        });
        expect(refusal.statusCode).toBe(503);
        expect((await getMetrics()).split('\n')).toContain(
          metricLabel + String(countBefore + 1),
        );

        let incoherentAttempts = 0;
        while (incoherentAttempts < 2) {
          upstream
            .intercept({
              method: 'POST',
              path: '/v3/create-micro-exercise',
              headers: { authorization: 'Bearer ' + devCredential },
              body: (body) => {
                const input: unknown = JSON.parse(body);
                return isRecord(input) && input['exercise_index'] === 1;
              },
            })
            .reply(200, captured);
          const incoherent = await app.inject({
            ...request,
            headers: {
              ...request.headers,
              'x-api-key': sandboxKey,
              'idempotency-key': 'wispace-qa-incoherent',
            },
            payload: { ...payload, exercise_index: 1 },
          });
          expect(incoherent.statusCode).toBe(502);
          expect(incoherent.json()).toMatchObject({
            error: {
              code: 'AI_SERVICE_CONTRACT_VIOLATION',
              retryable: false,
            },
          });
          incoherentAttempts += 1;
        }

        routing.paused = true;
        const reopen = {
          ...request,
          headers: {
            ...request.headers,
            'x-api-key': sandboxKey,
            'idempotency-key': 'wispace-qa-3',
          },
          payload: { ...payload, exercise_index: 2 },
        };
        const replay = await app.inject(reopen);
        expect(replay.statusCode).toBe(200);
        expect(replay.headers['idempotent-replay']).toBe('true');
        expect(replay.json<{ data: unknown }>().data).toEqual(data[3]);

        const paused = await app.inject({
          ...reopen,
          headers: {
            ...reopen.headers,
            'idempotency-key': 'wispace-qa-paused',
          },
        });
        expect(paused.statusCode).toBe(409);
        expect(paused.json()).toMatchObject({
          error: { code: 'WRITING_SESSION_RESTART_REQUIRED', retryable: false },
        });

        agent
          .get('https://writing.test')
          .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
          .reply(200, captured);
        const restarted = await app.inject({
          ...reopen,
          url: request.url.replace(
            session,
            '11111111-1111-4111-8111-111111111112',
          ),
          headers: {
            ...reopen.headers,
            'idempotency-key': 'wispace-qa-restarted',
          },
        });
        expect(restarted.statusCode).toBe(200);
        agent.assertNoPendingInterceptors();
      } finally {
        try {
          if (app === undefined) await agent.close();
          else await app.close();
        } finally {
          if (!useStandardToken) unlinkSync(credentialFile);
          rmdirSync(directory);
        }
      }
    },
  );
});
