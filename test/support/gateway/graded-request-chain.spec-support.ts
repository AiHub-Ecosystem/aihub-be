import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Tracer } from '@opentelemetry/api';
import { MockAgent } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { isRecord } from '@/common/is-record';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import { PASSWORD_HASHER } from '@/modules/auth/local-credentials/application/password-hasher.port';
import { AUTH_MFA_SERVICE } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  type InMemoryAuthState,
  createInMemoryAuthState,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryRefreshSessionAdapter } from '@/modules/auth/testing/in-memory/in-memory-refresh-session.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import {
  AccessTokenIssuerFake,
  HasherFake,
  LimiterFake,
  MfaFake,
  RefreshTokenIssuerFake,
} from '@/modules/auth/testing/local-auth.controller.spec-support';
import { USER_ACCESS_TOKEN_ISSUER } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { REFRESH_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import { REFRESH_TOKEN_ISSUER } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import { WEB_SESSION_CLIENT_SECRET } from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import {
  GRADED_ADMISSION,
  type GradedAdmissionDecision,
  type GradedAdmissionRequest,
} from '@/modules/gateway/admission/application/graded-admission.port';
import { OPERATION_SUSPENSION } from '@/modules/gateway/admission/application/operation-suspension.port';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { IDEMPOTENCY_REPOSITORY } from '@/modules/idempotency/application/idempotency-repository.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  API_KEY_AUTHENTICATOR,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { USER_IDENTITY_RESOLVER } from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import { END_USER_ERASURE_FENCE } from '@/modules/privacy/application/end-user-erasure-fence.port';
import { WRITING_EMBED_BUNDLE_STORAGE } from '@/modules/writing/grading/application/writing-embed-bundle.port';
import { WRITING_EMBED_CONFIG_REPOSITORY } from '@/modules/writing/grading/application/writing-embed-config.port';
import { WRITING_PRACTICE_ATTEMPT_REPOSITORY } from '@/modules/writing/grading/application/writing-practice-attempt.port';
import { WRITING_PRACTICE_EXERCISE_REPOSITORY } from '@/modules/writing/grading/application/writing-practice-exercise.port';
import { WRITING_PRACTICE_GRADE_REPOSITORY } from '@/modules/writing/grading/application/writing-practice-grade.port';
import { InMemoryWritingEmbedBundleStorage } from '@/modules/writing/grading/testing/in-memory-writing-embed-bundle.storage';
import { InMemoryWritingEmbedConfigRepository } from '@/modules/writing/grading/testing/in-memory-writing-embed-config.repository';
import { InMemoryWritingPracticeAttemptRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-attempt.repository';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { InMemoryWritingPracticeGradeRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-grade.repository';
import { fixtureJson } from '../fixtures/json-fixtures';
import { bootTestHttpApplication } from '../http/register-test-http-application';
import { overrideOpenEndUserErasureFence } from '../privacy/end-user-erasure-fence.testing';
import { useTestRuntimeConfiguration } from '../runtime/test-runtime-configuration';
import {
  GRADED_REQUEST_GUARDS,
  REQUIRED_OPERATION_METADATA,
} from './cross-module-identity';

export function operationsServedBy(controller: {
  prototype: object;
}): string[] {
  const prototype = controller.prototype as Record<string, unknown>;
  const operations: string[] = [];
  for (const name of Object.getOwnPropertyNames(prototype)) {
    const method = prototype[name];
    if (typeof method !== 'function') {
      continue;
    }
    const operation: unknown = Reflect.getMetadata(
      REQUIRED_OPERATION_METADATA,
      method,
    );
    if (typeof operation === 'string') {
      operations.push(operation);
    }
  }
  return operations;
}

export function fixture(name: string): Record<string, unknown> {
  const value = fixtureJson('ai-writing', name);
  if (!isRecord(value)) throw new Error(`Fixture ${name} must be an object`);
  return value;
}

export function providerFailureSample(name: string) {
  const sample = fixture(name);
  if (
    typeof sample['status'] !== 'number' ||
    !isRecord(sample['headers']) ||
    !isRecord(sample['body'])
  ) {
    throw new Error('provider failure sample is incomplete');
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(sample['headers'])) {
    if (typeof value !== 'string') {
      throw new Error('provider failure sample has an invalid header');
    }
    headers[key] = value;
  }
  return { status: sample['status'], headers, body: sample['body'] };
}

export const task1Request = fixture('grade-task1.request.json') as {
  question: string;
  url: string;
  topic: string;
  essay: string;
};

export function interceptWritingTask1(
  mockAgent: MockAgent,
  reply: () => unknown,
): void {
  mockAgent
    .get('https://ai-writing.test')
    .intercept({
      method: 'POST',
      path: '/v1/grading-feedback-task1',
      body: JSON.stringify({
        question: task1Request.question,
        topic: task1Request.topic,
        essay: task1Request.essay,
        url: task1Request.url,
      }),
      // ADR-0289: the configured legacy token is never sent to AI Writing.
      headers: (headers: Record<string, string>) =>
        headers['authorization'] === undefined,
    })
    .reply(200, reply)
    .persist();
}

export const microExerciseRequest = {
  topic: 'education',
  writing_task: 2,
  criterion: 'grammatical_range_accuracy',
  error_code: 'provider-added-code',
  prompt: 'Use the target form.',
  question_type: 'grammar',
  comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
};

export const longWritingExerciseRequest = {
  topic: 'education',
  writing_task: 2,
  errors: [
    {
      criterion: 'grammatical_range_accuracy',
      error_code: 'GRA01',
      prompt: 'Use the target form.',
      question_type: 'grammar',
      comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
    },
    {
      criterion: 'coherence_cohesion',
      error_code: 'CC01',
      prompt: 'Connect the ideas.',
      question_type: 'cohesion',
      comments: [{ quote: 'Also,', explanation: 'Link the clauses.' }],
    },
  ],
};

export const microGradeRequest = {
  exercise_type: 'short_writing',
  instruction: 'Write one sentence.',
  question_no: 1,
  question_text: 'Use a conjunction.',
  question_image: null,
  hint: [],
  sample_answer: 'I stayed home because it rained.',
  ai_grading_rubric: 'Uses a correct conjunction.',
  user_answer: 'I stayed home because it rained.',
};

/**
 * The known-good order, written out literally rather than derived from the
 * declarations. This is deliberate: if the executing chain were compared against
 * the (mutable) declaration, reordering the declaration would still match
 * itself and pass, so "moving a step fails verification" would be false.
 * ADR-0018 requires quota to be read before concurrency admission; the retry
 * budget also precedes quota so its refusal takes priority over a replay; these
 * checks and concurrency admission now run inside GradedPipelineEngine.
 */
// Only a deadline to fail fast: a request blocked behind the hanging provider
// would otherwise wait out the 30 s provider deadline. It is far above any
// runner slowdown, so it never decides the outcome of a healthy run.
export const BLOCKED_AFTER_MS = 5_000;

export async function completesWhileSpeakingHangs<T>(
  work: Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const blocked = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('blocked while AI Speaking hangs')),
      BLOCKED_AFTER_MS,
    );
  });
  try {
    return await Promise.race([work, blocked]); // real-timer-ok: bounds a request that may hang
  } finally {
    clearTimeout(timer);
  }
}

export const EXPECTED_ORDER = [
  'ApiKeyGuard',
  'UserIdentityGuard',
  'GradedAdmission',
  'ConcurrencyPermit',
] as const;

export class GradedRequestChainHarness {
  app!: NestFastifyApplication;
  mockAgent!: MockAgent;
  authState!: InMemoryAuthState;
  authenticatedApiKey: AuthenticatedApiKey | undefined;
  readonly executed: string[] = [];
  readonly retryBudgetCounts = new Map<
    string,
    { readonly firstAttempts: number; repeats: number }
  >();
  readonly practiceExercises = new InMemoryWritingPracticeExerciseRepository();
  readonly practiceAttempts = new InMemoryWritingPracticeAttemptRepository();
  readonly practiceGrades = new InMemoryWritingPracticeGradeRepository();
  readonly embedConfigs = new InMemoryWritingEmbedConfigRepository();
  readonly embedBundle = new InMemoryWritingEmbedBundleStorage();
  readonly idempotencyRepository = new InMemoryIdempotencyRepository();
  /** Set while an erasure workflow is open for every subject in the harness. */
  fenced = false;

  async init(options: { readonly tracer?: Tracer } = {}): Promise<void> {
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
      AIHUB_PRODUCTION_HOST: 'api.test',
      DOWNSTREAM_AI_WRITING_TOKEN: 'writing-token',
      DOWNSTREAM_AI_WRITING_URL: 'https://ai-writing.test',
      DOWNSTREAM_AI_SPEAKING_TOKEN: 'speaking-token',
      DOWNSTREAM_AI_SPEAKING_URL: 'https://ai-speaking.test',
    });

    // Record the real authentication guards; admission and concurrency are
    // observed at their application ports below.
    const executed = this.executed;
    for (const guard of GRADED_REQUEST_GUARDS) {
      const original = guard.prototype.canActivate;
      jest
        .spyOn(guard.prototype, 'canActivate')
        .mockImplementation(async function (this: unknown, context) {
          executed.push(guard.name);
          return original.call(this, context);
        });
    }

    this.mockAgent = new MockAgent();
    this.mockAgent.disableNetConnect();
    interceptWritingTask1(this.mockAgent, () =>
      fixture('grade-task1.response.json'),
    );
    this.mockAgent
      .get('https://ai-speaking.test')
      .intercept({ method: 'POST', path: '/simulate-provider-hang' })
      .reply(200, {})
      .delay(30_000)
      .persist();

    this.authState = createInMemoryAuthState();
    const moduleRef = await overrideOpenEndUserErasureFence(
      Test.createTestingModule({ imports: [AppModule] }),
    )
      .overrideProvider(END_USER_ERASURE_FENCE)
      .useValue({ isFenced: async () => this.fenced })
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(new InMemoryUserAccountAdapter(this.authState))
      .overrideProvider(PASSWORD_HASHER)
      .useValue(new HasherFake())
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(new LimiterFake())
      .overrideProvider(REFRESH_SESSION_REPOSITORY)
      .useValue(new InMemoryRefreshSessionAdapter(this.authState))
      .overrideProvider(USER_ACCESS_TOKEN_ISSUER)
      .useValue(new AccessTokenIssuerFake())
      .overrideProvider(REFRESH_TOKEN_ISSUER)
      .useValue(new RefreshTokenIssuerFake())
      .overrideProvider(AUTH_MFA_SERVICE)
      .useValue(new MfaFake())
      .overrideProvider(DownstreamHttpClient)
      .useValue(
        new DownstreamHttpClient(
          {
            'ai-writing': 'https://ai-writing.test',
            'ai-speaking': 'https://ai-speaking.test',
          },
          this.mockAgent,
        ),
      )
      .overrideProvider(IDEMPOTENCY_REPOSITORY)
      .useValue(this.idempotencyRepository)
      .overrideProvider(WRITING_PRACTICE_EXERCISE_REPOSITORY)
      .useValue(this.practiceExercises)
      .overrideProvider(WRITING_PRACTICE_ATTEMPT_REPOSITORY)
      .useValue(this.practiceAttempts)
      .overrideProvider(WRITING_PRACTICE_GRADE_REPOSITORY)
      .useValue(this.practiceGrades)
      .overrideProvider(WRITING_EMBED_CONFIG_REPOSITORY)
      .useValue(this.embedConfigs)
      .overrideProvider(WRITING_EMBED_BUNDLE_STORAGE)
      .useValue(this.embedBundle)
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue(noOpDispatchAttemptRecord)
      .overrideProvider(OPERATION_SUSPENSION)
      .useValue({ isSuspended: async () => false })
      .overrideProvider(RATE_LIMITER)
      .useValue({ consume: async () => ({ allowed: true }) })
      .overrideProvider(WEB_SESSION_CLIENT_SECRET)
      .useValue({ resolve: () => 'test-bff-client-secret' })
      // Declared identities only: the real resolver reaches JWKS infrastructure
      // this lane does not run.
      .overrideProvider(USER_IDENTITY_RESOLVER)
      .useValue({
        resolve: async (input: {
          readonly value?: string;
          readonly organizationId: string;
        }) => ({
          userId: input.value ?? 'generated-user',
          organizationId: input.organizationId,
          scopes: [],
          mode: 'declared_id',
        }),
      })
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue({
        authenticate: async () => {
          if (this.authenticatedApiKey === undefined) {
            throw new Error('No authenticated API key was configured');
          }
          return this.authenticatedApiKey;
        },
        authenticateByHash: async () => {
          if (this.authenticatedApiKey === undefined) {
            throw new Error('No authenticated API key was configured');
          }
          return this.authenticatedApiKey;
        },
      })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({
        consume: async (
          request: GradedAdmissionRequest,
        ): Promise<GradedAdmissionDecision> => {
          this.executed.push('GradedAdmission');
          const key = request.idempotencyKey;
          if (key !== undefined) {
            const state = this.retryBudgetCounts.get(key);
            if (state === undefined) {
              this.retryBudgetCounts.set(key, { firstAttempts: 1, repeats: 0 });
            } else if (state.repeats >= 1) {
              return { stage: 'retry_budget', retryAfterMs: 60_000 };
            } else {
              state.repeats += 1;
            }
          }
          return { stage: 'admitted' };
        },
      })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => {
          this.executed.push('ConcurrencyPermit');
          return {
            allowed: true,
            lease: { release: async () => undefined },
          };
        },
      })
      .compile();

    this.app = await bootTestHttpApplication(
      moduleRef,
      options.tracer === undefined ? {} : { tracer: options.tracer },
    );
  }

  async close(): Promise<void> {
    jest.restoreAllMocks();
    await this.app.close();
  }

  reset(): void {
    this.executed.length = 0;
    this.retryBudgetCounts.clear();
    this.authState.reset();
    this.practiceExercises.clear();
    this.practiceAttempts.clear();
    this.practiceGrades.clear();
    this.embedConfigs.clear();
    this.embedBundle.clear();
    this.authenticatedApiKey = undefined;
    this.fenced = false;
  }
}
