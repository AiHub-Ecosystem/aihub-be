import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { internalError } from '@/common/errors/app-error';
import type { PracticeExerciseResponseEnvelope } from '@/contracts/writing/v2/exercises';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import {
  type AuthenticatedRequest,
  getAuthenticatedApiKey,
} from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  WritingPracticeExerciseSnapshots,
} from '@/modules/writing/grading/application/writing-practice-exercise.service';

@Controller()
@UseGuards(ApiKeyGuard, UserIdentityGuard)
export class WritingPracticeExerciseController {
  constructor(
    @Inject(WRITING_PRACTICE_EXERCISE_SNAPSHOTS)
    private readonly practiceSnapshots: WritingPracticeExerciseSnapshots,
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
    const authenticated = getAuthenticatedApiKey(request);
    const identity = request.aihubIdentity;
    if (identity === undefined) {
      throw internalError('writing practice exercise identity is missing');
    }
    const data = await this.practiceSnapshots.get(
      {
        environment: authenticated.environment,
        organizationId: authenticated.organizationId,
        endUserId: identity.userId,
      },
      exerciseId,
    );
    return {
      data,
      meta: { request_id: String(request.id) },
    };
  }
}
