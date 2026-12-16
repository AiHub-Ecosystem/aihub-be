import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { internalError } from '@/common/errors/app-error';
import { getRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  PracticeAttemptResponseEnvelopeSchema,
  type PracticeExerciseResponseEnvelope,
  SubmitPracticeAttemptRequestSchema,
} from '@/contracts/writing/v2/exercises';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import {
  type AuthenticatedRequest,
  getAuthenticatedApiKey,
} from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';
import { SubmitWritingPracticeAttempt } from '@/modules/writing/grading/application/submit-writing-practice-attempt';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  WritingPracticeExerciseSnapshots,
} from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { Static } from '@sinclair/typebox';

function ownerOf(request: AuthenticatedRequest): WritingPracticeExerciseOwner {
  const authenticated = getAuthenticatedApiKey(request);
  const identity = request.aihubIdentity;
  if (identity === undefined) {
    throw internalError('writing practice exercise identity is missing');
  }
  return {
    environment: authenticated.environment,
    organizationId: authenticated.organizationId,
    endUserId: identity.userId,
  };
}

@Controller()
@UseGuards(ApiKeyGuard, UserIdentityGuard)
export class WritingPracticeExerciseController {
  constructor(
    @Inject(WRITING_PRACTICE_EXERCISE_SNAPSHOTS)
    private readonly practiceSnapshots: WritingPracticeExerciseSnapshots,
    @Inject(SubmitWritingPracticeAttempt)
    private readonly submitAttempt: SubmitWritingPracticeAttempt,
  ) {}

  @Get(compatibleRoutePaths('writing.practiceExercises.get'))
  // The GET is a public route, not a catalog operation; the scope check rides
  // on the practice-create operation like the chart-upload routes do.
  @RequireOperation('writing.v2.practice-sessions.micro-exercises.create')
  @UseGuards(RateLimitGuard)
  @HttpCode(PUBLIC_ROUTES['writing.practiceExercises.get'].successStatus)
  async get(
    @Req() request: AuthenticatedRequest,
    @Param('exerciseId') exerciseId: string,
  ): Promise<PracticeExerciseResponseEnvelope> {
    const data = await this.practiceSnapshots.get(ownerOf(request), exerciseId);
    return {
      data,
      meta: { request_id: String(request.id) },
    };
  }

  @Post(compatibleRoutePaths('writing.practiceExercises.attempts.create'))
  @RequireOperation('writing.v2.practice-sessions.micro-exercises.create')
  @UseGuards(RateLimitGuard)
  @HttpCode(
    PUBLIC_ROUTES['writing.practiceExercises.attempts.create'].successStatus,
  )
  async submit(
    @Req() request: AuthenticatedRequest,
    @Param('exerciseId') exerciseId: string,
    @Body() body: unknown,
  ): Promise<Static<typeof PracticeAttemptResponseEnvelopeSchema>> {
    const lifecycle = getRequestLifecycle(request.raw);
    if (lifecycle === undefined) {
      throw internalError('writing practice attempt lifecycle is missing');
    }
    const timeoutMs =
      PUBLIC_ROUTES['writing.practiceExercises.attempts.create'].timeoutMs;
    const header = request.headers['idempotency-key'];
    const data = await this.submitAttempt.execute({
      owner: ownerOf(request),
      exerciseId,
      idempotencyKey: typeof header === 'string' ? header : undefined,
      requestId: String(request.id),
      signal: lifecycle.signal,
      deadlineAt: new Date(lifecycle.receivedAt.getTime() + timeoutMs),
      timeoutMs,
      body: parseRequestBody(SubmitPracticeAttemptRequestSchema, body, request),
    });
    return {
      data,
      meta: { request_id: String(request.id) },
    };
  }
}
