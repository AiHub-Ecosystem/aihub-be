import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import { getRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import {
  type SpeakingGradingJobPollResponse,
  type SpeakingGradingJobSubmitRequest,
  SpeakingGradingJobSubmitRequestSchema,
  type SpeakingGradingJobSubmitResponse,
} from '@/contracts/speaking/v2/grading-job';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import { ApiKeyUserIdentityGuard } from '@/modules/identity/api-keys/presentation/guards/api-key-user-identity.guard';
import { RequireApiKeyScope } from '@/modules/identity/shared/presentation/access-control/require-api-key-scope.decorator';
import {
  type AuthenticatedRequest,
  getAuthenticatedApiKey,
} from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { GetSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/get-speaking-grading-job';
import { SubmitSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/submit-speaking-grading-job';
import { speakingRequestOwner } from '@/modules/speaking/shared/presentation/speaking-request-owner';

@Controller()
@UseGuards(ApiKeyUserIdentityGuard)
export class SpeakingGradingJobsController {
  constructor(
    @Inject(SubmitSpeakingGradingJob)
    private readonly submitJob: SubmitSpeakingGradingJob,
    @Inject(GetSpeakingGradingJob)
    private readonly getJob: GetSpeakingGradingJob,
  ) {}

  @Post(compatibleRoutePaths('speaking.gradingJobs.create'))
  @RequireApiKeyScope(
    PUBLIC_ROUTES['speaking.gradingJobs.create'].requiredScope,
  )
  @HttpCode(PUBLIC_ROUTES['speaking.gradingJobs.create'].successStatus)
  async submit(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SpeakingGradingJobSubmitResponse> {
    const authenticated = getAuthenticatedApiKey(request);
    const identity = request.aihubIdentity;
    if (identity === undefined) throw userIdentityRequired();
    const parsed: SpeakingGradingJobSubmitRequest = parseRequestBody(
      SpeakingGradingJobSubmitRequestSchema,
      body,
      request,
    );
    const lifecycle = getRequestLifecycle(request.raw);
    const requestContext = createRequestContext({
      requestId: String(request.id),
      receivedAt: lifecycle?.receivedAt ?? new Date(),
      ...(lifecycle === undefined ? {} : { signal: lifecycle.signal }),
      deadlineMs: PUBLIC_ROUTES['speaking.gradingJobs.create'].timeoutMs,
      organizationId: authenticated.organizationId,
      apiKeyId: authenticated.apiKeyId,
      environment: authenticated.environment,
      userId: identity.userId,
      identityMode: identity.mode,
      scopes: authenticated.scopes,
    });
    const idempotencyKey = request.headers['idempotency-key'];
    const execution = await this.submitJob.execute({
      context: requestContext,
      authenticated,
      request: parsed,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    if (execution.replay) {
      reply.header('Idempotent-Replay', 'true');
    }
    return {
      data: execution.result,
      meta: { request_id: requestContext.requestId },
    };
  }

  @Get(compatibleRoutePaths('speaking.gradingJobs.get'))
  @RequireApiKeyScope(PUBLIC_ROUTES['speaking.gradingJobs.get'].requiredScope)
  @UseGuards(RateLimitGuard)
  @HttpCode(PUBLIC_ROUTES['speaking.gradingJobs.get'].successStatus)
  async poll(
    @Req() request: AuthenticatedRequest,
    @Param('jobId') jobId: string,
  ): Promise<SpeakingGradingJobPollResponse> {
    const result = await this.getJob.execute({
      owner: speakingRequestOwner(request),
      jobId,
    });
    return {
      data: result,
      meta: { request_id: String(request.id) },
    };
  }
}
