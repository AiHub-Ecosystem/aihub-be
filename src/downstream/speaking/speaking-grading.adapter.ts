import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import { isRecord } from '@/common/is-record';
import type { RequestContext } from '@/common/request-context/request-context';
import { Value } from '@sinclair/typebox/value';

import { OrganizationIdSchema } from '@/contracts/organization/organization-id';
import type {
  SpeakingGradeInput,
  SpeakingGradeResponse,
} from '@/contracts/speaking/grading';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import type {
  DownstreamErrorHint,
  DownstreamIdentityHeaders,
  DownstreamMultipartBody,
  DownstreamRequest,
} from '@/downstream/downstream.types';
import {
  invalidDeclaredUserId,
  isEndUserId,
} from '@/modules/identity/public/end-user-id';
import { parseSpeakingGradeResponse } from './speaking-grading-response.adapter';

const SPEAKING_IDENTITY_CONTEXT_ERROR_CODE = 'INTERNAL_ERROR';

export function requiredSpeakingUserId(context: RequestContext): string {
  const userId = context.userId;
  if (userId === undefined || userId.trim().length === 0) {
    throw userIdentityRequired();
  }
  if (!isEndUserId(userId)) {
    throw invalidDeclaredUserId();
  }
  return userId;
}

export function requiredSpeakingIdentityHeaders(
  context: RequestContext,
): DownstreamIdentityHeaders {
  const organizationId = context.organizationId;
  if (
    organizationId === undefined ||
    !Value.Check(OrganizationIdSchema, organizationId)
  ) {
    throw new AppError({
      code: SPEAKING_IDENTITY_CONTEXT_ERROR_CODE,
      message: 'Speaking identity context is incomplete',
      retryable: false,
    });
  }

  const identityMode = context.identityMode;
  if (identityMode !== 'declared_id' && identityMode !== 'signed_assertion') {
    throw new AppError({
      code: SPEAKING_IDENTITY_CONTEXT_ERROR_CODE,
      message: 'Speaking identity context is incomplete',
      retryable: false,
    });
  }

  return {
    'x-aihub-organization-id': organizationId,
    'x-aihub-user-id': requiredSpeakingUserId(context),
    'x-aihub-user-identity-mode': identityMode,
  };
}

/**
 * The provider answers audio it cannot decode with a 500 whose FastAPI
 * `detail` carries this marker (captured in
 * test/fixtures/ai-speaking/grading-convert-audio.500.json, #247). That is the
 * caller's file, not a provider outage, so retrying cannot help. No other
 * marker is mapped until it has been captured the same way.
 */
const UNREADABLE_AUDIO_MARKER = '[error_convert_audio]';

export function parseSpeakingGradingError(
  status: number,
  body: unknown,
): DownstreamErrorHint | undefined {
  if (
    status >= 500 &&
    isRecord(body) &&
    'detail' in body &&
    typeof body['detail'] === 'string' &&
    body['detail'].includes(UNREADABLE_AUDIO_MARKER)
  ) {
    return {
      code: 'AUDIO_UNREADABLE',
      message:
        'The audio could not be read; upload a valid recording in a supported format',
      retryable: false,
    };
  }
  return undefined;
}

/** The one audio-file multipart body both Speaking grading adapters send. */
export function audioMultipartBody(
  fields: Record<string, string>,
  audio: {
    readonly blob: Blob;
    readonly filename: string;
    readonly contentType?: string;
  },
): DownstreamMultipartBody {
  return {
    kind: 'multipart',
    fields,
    file: {
      fieldName: 'audio',
      blob: audio.blob,
      filename: audio.filename,
      contentType:
        audio.contentType === undefined || audio.contentType === ''
          ? 'application/octet-stream'
          : audio.contentType,
    },
  };
}

function appendOptional(
  fields: Record<string, string>,
  name: string,
  value: string | undefined,
): void {
  if (value !== undefined) {
    fields[name] = value;
  }
}

export const speakingGradingAdapter: DownstreamAdapterFor<'speaking.grading'> =
  {
    operation: 'speaking.grading',
    downstream: 'ai-speaking',

    buildRequest(
      input: SpeakingGradeInput,
      context: RequestContext,
    ): DownstreamRequest {
      const fields: Record<string, string> = {
        user_id: requiredSpeakingUserId(context),
        part: String(input.part),
        question_id: input.questionId,
      };
      appendOptional(fields, 'prompt_text', input.promptText);
      appendOptional(fields, 'test_type', input.testType);
      appendOptional(fields, 'test_code', input.testCode);
      appendOptional(fields, 'transcript', input.transcript);

      const body = audioMultipartBody(fields, input.audio);

      return {
        method: 'POST',
        path: OPERATION_CATALOG['speaking.grading'].downstreamPath,
        headers: requiredSpeakingIdentityHeaders(context),
        body,
      };
    },

    parseResponse(response): SpeakingGradeResponse {
      return parseSpeakingGradeResponse(response.body);
    },

    parseError: parseSpeakingGradingError,
  };
