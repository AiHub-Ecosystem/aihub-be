import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppError } from '@/common/errors/app-error';
import { registerBodySizeGuard } from '@/common/http/hooks/body-size.hook';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import { generateRequestId } from '@/common/request-context/request-id';
import {
  GRADED_ADMISSION,
  type GradedAdmissionDecision,
  type GradedAdmissionPort,
  type GradedAdmissionRequest,
} from '@/modules/gateway/admission/application/graded-admission.port';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import {
  SANDBOX_DISPATCH_BUDGET,
  type SandboxDispatchBudgetPort,
} from '@/modules/gateway/public/sandbox-dispatch-budget';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { ApiKeyUserIdentityGuard } from '@/modules/identity/api-keys/presentation/guards/api-key-user-identity.guard';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { HttpExceptionFilter } from '@/modules/metering/shared/presentation/http-exception.filter';
import type { MeteringFinalizerPort } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { SPEAKING_AUDIO_UPLOAD_REPOSITORY } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { GetSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/get-speaking-grading-job';
import {
  SPEAKING_GRADING_JOB_QUEUE,
  SPEAKING_GRADING_JOB_REPOSITORY,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';
import { SubmitSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/submit-speaking-grading-job';
import { SpeakingGradingJobsController } from '@/modules/speaking/grading-jobs/presentation/speaking-grading-jobs.controller';
import {
  BACKLOG_BOUNDS,
  FakeAudioRepository,
  FakeJobRepository,
  FakeQueue,
  OWNER,
  REQUEST_BODY,
  speakingAsset,
} from './speaking-grading-jobs.fixtures';
export function json(response: { readonly payload: string }): unknown {
  return JSON.parse(response.payload);
}

export class SpeakingGradingJobsHarness {
  app!: NestFastifyApplication;
  repository!: FakeJobRepository;
  audioRepository!: FakeAudioRepository;
  queue!: FakeQueue;
  admissionDecision: GradedAdmissionDecision | undefined;
  admissionCalls!: GradedAdmissionRequest[];
  pollRateLimitCalls!: number;
  idempotencyRepo!: InMemoryIdempotencyRepository;
  idempotency!: IdempotencyServicePort;
  sandboxReservations!: string[];
  sandboxFailure: AppError | undefined;
  nextKey = 0;
  monthlyQuota: number | null = 2;
  clock = new Date();
  readonly backlogBounds = { ...BACKLOG_BOUNDS };

  async init(): Promise<void> {
    this.repository = new FakeJobRepository();
    this.audioRepository = new FakeAudioRepository();
    this.queue = new FakeQueue();
    this.admissionCalls = [];
    this.pollRateLimitCalls = 0;
    this.sandboxReservations = [];
    this.idempotencyRepo = new InMemoryIdempotencyRepository();
    this.idempotency = new IdempotencyService(this.idempotencyRepo);
    const admission: GradedAdmissionPort = {
      consume: async (request) => {
        this.admissionCalls.push(request);
        if (this.admissionDecision !== undefined) return this.admissionDecision;
        if (
          request.monthlyRequestQuota !== null &&
          request.monthlyRequestQuota <= 0
        ) {
          return { stage: 'quota', quota: request.monthlyRequestQuota };
        }
        return { stage: 'admitted' };
      },
    };
    const sandboxBudget: SandboxDispatchBudgetPort = {
      reserve: async (input) => {
        if (this.sandboxFailure !== undefined) throw this.sandboxFailure;
        this.sandboxReservations.push(input.requestId);
        return true;
      },
      release: async (_organizationId, jobId) => {
        this.sandboxReservations.splice(
          this.sandboxReservations.indexOf(jobId),
          1,
        );
      },
      allowanceFor: async () => null,
    };
    const authenticatedGuard = {
      canActivate: (context: import('@nestjs/common').ExecutionContext) => {
        const request = context
          .switchToHttp()
          .getRequest<AuthenticatedRequest>();
        const organizationHeader = request.headers['x-test-org'];
        const environmentHeader = request.headers['x-test-environment'];
        const identityHeader = request.headers['x-user-identity'];
        const organizationId =
          typeof organizationHeader === 'string'
            ? organizationHeader
            : OWNER.organizationId;
        const environment =
          environmentHeader === 'sandbox' ? 'sandbox' : 'production';
        const endUserId =
          typeof identityHeader === 'string' ? identityHeader : OWNER.endUserId;
        request.aihubAuth = {
          organizationId,
          apiKeyId: 'ak_test',
          environment,
          scopes: ['speaking.grade'],
          rateLimitRpm: 60,
          maxConcurrent: 4,
          monthlyRequestQuota: this.monthlyQuota,
          hardStopOnQuota: true,
          allowedEnvironments: [environment],
        };
        request.aihubIdentity = {
          userId: endUserId,
          organizationId,
          scopes: [],
          mode: 'declared_id',
        };
        return true;
      },
    };
    const testingModule = Test.createTestingModule({
      controllers: [SpeakingGradingJobsController],
      providers: [
        {
          provide: SubmitSpeakingGradingJob,
          useValue: new SubmitSpeakingGradingJob(
            this.repository,
            this.queue,
            this.audioRepository,
            admission,
            sandboxBudget,
            this.idempotency,
            { isSuspended: async () => false },
            jest.fn(),
            this.backlogBounds,
            () => this.clock,
          ),
        },
        {
          provide: GetSpeakingGradingJob,
          useValue: new GetSpeakingGradingJob(this.repository),
        },
        { provide: SPEAKING_GRADING_JOB_REPOSITORY, useValue: this.repository },
        { provide: SPEAKING_GRADING_JOB_QUEUE, useValue: this.queue },
        {
          provide: SPEAKING_AUDIO_UPLOAD_REPOSITORY,
          useValue: this.audioRepository,
        },
        { provide: GRADED_ADMISSION, useValue: admission },
        { provide: SANDBOX_DISPATCH_BUDGET, useValue: sandboxBudget },
        { provide: IDEMPOTENCY_SERVICE, useValue: this.idempotency },
      ],
    })
      .overrideGuard(ApiKeyUserIdentityGuard)
      .useValue(authenticatedGuard)
      .overrideGuard(RateLimitGuard)
      .useValue({
        canActivate: async () => {
          this.pollRateLimitCalls += 1;
          return true;
        },
      });
    const moduleRef = await testingModule.compile();
    this.app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    this.app.useGlobalFilters(
      new HttpExceptionFilter({
        finalize: async () => undefined,
        recordUndeliveredResponse: async () => undefined,
      } satisfies MeteringFinalizerPort),
    );
    registerBodySizeGuard(this.app.getHttpAdapter().getInstance());
    registerRequestLifecycle(this.app.getHttpAdapter().getInstance());
    registerSecurityHeaders(this.app.getHttpAdapter().getInstance());
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
  }

  reset(): void {
    this.repository.jobs.clear();
    this.repository.quotaReservations.clear();
    this.repository.refuseBacklog = false;
    this.repository.backlogFailure = undefined;
    this.monthlyQuota = 2;
    this.clock = new Date();
    Object.assign(this.backlogBounds, BACKLOG_BOUNDS);
    this.repository.roomChecks.length = 0;
    this.repository.refuseInFlight = false;
    this.audioRepository.assets.clear();
    this.audioRepository.seed(speakingAsset());
    this.queue.attempts.length = 0;
    this.queue.enqueued.length = 0;
    this.queue.failNext = false;
    this.admissionCalls.length = 0;
    this.admissionDecision = undefined;
    this.pollRateLimitCalls = 0;
    this.sandboxReservations.length = 0;
    this.sandboxFailure = undefined;
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'x-api-key': 'test-key',
      'x-user-identity': OWNER.endUserId,
      ...extra,
    };
  }

  key(): string {
    this.nextKey += 1;
    return `speaking-job-${this.nextKey}`;
  }

  async submit(
    body: typeof REQUEST_BODY = REQUEST_BODY,
    requestHeaders: Record<string, string> = this.headers(),
  ) {
    return this.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/grading-jobs',
      headers: { 'content-type': 'application/json', ...requestHeaders },
      payload: body,
    });
  }
}
