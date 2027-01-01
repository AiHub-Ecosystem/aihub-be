import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { invalidRequest } from '@/common/errors/invalid-request';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import {
  callerIsAuthenticated,
  parseRequestBody,
} from '@/common/http/parsing/parse-request-body';
import { withStageSpan } from '@/common/observability/tracing/with-stage-span';
import type { RuntimeConfiguration } from '@/config/runtime-configuration';
import {
  type SpeakingGradeJsonInput,
  SpeakingGradeJsonRequestSchema,
  type SpeakingGradeResponse,
} from '@/contracts/speaking/grading';
import type { DispatchResult } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineEnginePort,
  createGradedPipelineContext,
} from '@/modules/gateway/public/graded-pipeline';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import { GradedRequest } from '@/modules/identity/shared/presentation/access-control/graded-request.decorator';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import {
  type AuthenticatedRequest,
  getAuthenticatedApiKey,
} from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { SpeakingRecordingAccess } from '@/modules/speaking/audio/application/speaking-recording-access';
import {
  SPEAKING_AUDIO_URL_REJECTION_RECORDER,
  type SpeakingAudioUrlRejectionRecorderPort,
} from '@/modules/speaking/grading/application/speaking-audio-url-rejection-recorder.port';
import { isApprovedSpeakingAudioUrl } from '@/modules/speaking/grading/application/speaking-audio-url.policy';
import {
  SPEAKING_MULTIPART_PARSER,
  type SpeakingMultipartParserPort,
} from '@/modules/speaking/grading/application/speaking-multipart-parser.port';
import {
  type InFlightCeiling,
  SPEAKING_UPLOAD_CEILING,
} from '@/modules/speaking/grading/application/speaking-upload-ceiling';
import { speakingRequestOwner } from '@/modules/speaking/shared/presentation/speaking-request-owner';
import { createFastifySpeakingMultipartSource } from './fastify-speaking-multipart.source';

const OPERATION = 'speaking.grading' as const;
const JSON_OPERATION = 'speaking.grading-json' as const;

interface ParsedJsonBody {
  readonly input: SpeakingGradeJsonInput;
  /** The Audio asset a customer recording URL names; undefined for a catalogue sample. */
  readonly assetId: string | undefined;
}

function parseJsonBody(
  body: unknown,
  request: AuthenticatedRequest,
  configuration: Pick<
    RuntimeConfiguration,
    'SEAWEEDFS_AUDIO_ASSET_BUCKET' | 'SEAWEEDFS_BUCKET'
  >,
  rejections: SpeakingAudioUrlRejectionRecorderPort,
): ParsedJsonBody {
  const parsed = parseRequestBody(
    SpeakingGradeJsonRequestSchema,
    body,
    request,
  );
  const policy = isApprovedSpeakingAudioUrl(parsed.audio_url, {
    organizationId: getAuthenticatedApiKey(request).organizationId,
    audioAssetBucket: configuration.SEAWEEDFS_AUDIO_ASSET_BUCKET,
    sampleBucket: configuration.SEAWEEDFS_BUCKET,
  });
  if (!policy.approved) {
    rejections.record(policy.reason);
    throw invalidRequest();
  }

  return {
    assetId: policy.assetId,
    input: {
      audioUrl: parsed.audio_url,
      part: parsed.part,
      questionId: parsed.question_id,
      ...(parsed.prompt_text === undefined
        ? {}
        : { promptText: parsed.prompt_text }),
      // Parsing applies this default; fallback satisfies exact optional types.
      testType: parsed.test_type ?? 'Practice',
      ...(parsed.test_code === undefined ? {} : { testCode: parsed.test_code }),
      ...(parsed.transcript === undefined
        ? {}
        : { transcript: parsed.transcript }),
    },
  };
}

@Controller()
@GradedRequest()
export class SpeakingGradingController {
  constructor(
    @Inject(GRADED_PIPELINE_ENGINE)
    private readonly gradedRequest: GradedPipelineEnginePort,
    @Inject(SPEAKING_MULTIPART_PARSER)
    private readonly multipartParser: SpeakingMultipartParserPort,
    @Inject(SPEAKING_UPLOAD_CEILING)
    private readonly uploadCeiling: InFlightCeiling,
    @Inject(REQUEST_ENVIRONMENT_CONFIG)
    private readonly configuration: Pick<
      RuntimeConfiguration,
      'SEAWEEDFS_AUDIO_ASSET_BUCKET' | 'SEAWEEDFS_BUCKET'
    >,
    @Inject(SPEAKING_AUDIO_URL_REJECTION_RECORDER)
    private readonly urlRejections: SpeakingAudioUrlRejectionRecorderPort,
    @Inject(SpeakingRecordingAccess)
    private readonly recordings: SpeakingRecordingAccess,
  ) {}

  @Post(OPERATION_CATALOG[OPERATION].path)
  @HttpCode(200)
  @RequireOperation(OPERATION)
  async grade(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<SpeakingGradeResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(request, reply, OPERATION, async (signal) => {
        // Acquire before reading the body, so a refused upload never buffers audio.
        const release = this.uploadCeiling.enter();
        try {
          const source = createFastifySpeakingMultipartSource(request);
          const input = await withStageSpan(
            'graded.speaking.multipart_parse',
            { 'aihub.operation': OPERATION },
            async () =>
              this.multipartParser.parse(
                source,
                signal,
                callerIsAuthenticated(request),
              ),
          );
          return { input, release };
        } catch (error) {
          release();
          throw error;
        }
      }),
    );
  }

  @Post(OPERATION_CATALOG[JSON_OPERATION].path)
  @HttpCode(200)
  @RequireOperation(JSON_OPERATION)
  async gradeJson(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<SpeakingGradeResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(request, reply, JSON_OPERATION, async () => {
        const { input, assetId } = parseJsonBody(
          body,
          request,
          this.configuration,
          this.urlRejections,
        );
        // A customer recording must be a live Audio asset of this End User
        // (ADR-0070). Admission has already run, so a refused lookup is
        // charged to the rate limit like any request; it bills nothing, so it
        // takes no monthly quota (ADR-0018).
        let gradingInput = input;
        if (assetId !== undefined) {
          if (request.aihubIdentity?.generated === true) {
            reply.removeHeader('X-User-Identity');
            throw userIdentityRequired();
          }
          gradingInput = {
            ...input,
            audioUrl: await withStageSpan(
              'graded.speaking.audio_url_resolution',
              { 'aihub.operation': JSON_OPERATION },
              async () =>
                this.recordings.gradingUrl(
                  { ...speakingRequestOwner(request), assetId },
                  input.audioUrl,
                ),
            ),
          };
        }
        return { input: gradingInput };
      }),
    );
  }
}
