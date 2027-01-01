import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { RequestContext } from '@/common/request-context/request-context';
import type {
  SpeakingGradeJsonInput,
  SpeakingGradeResponse,
} from '@/contracts/speaking/grading';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import type { DownstreamRequest } from '@/downstream/downstream.types';
import { requiredEndUserId } from '@/downstream/identity-headers';
import { parseSpeakingGradeResponse } from './speaking-grading-response.adapter';
import { speakingIdentityHeaders } from './speaking-identity-headers';

function appendOptional(
  body: Record<string, unknown>,
  name: string,
  value: string | null | undefined,
): void {
  if (value !== undefined) {
    body[name] = value;
  }
}

export const speakingGradingJsonAdapter: DownstreamAdapterFor<'speaking.grading-json'> =
  {
    operation: 'speaking.grading-json',
    downstream: 'ai-speaking',

    buildRequest(
      input: SpeakingGradeJsonInput,
      context: RequestContext,
    ): DownstreamRequest {
      const body: Record<string, unknown> = {
        user_id: requiredEndUserId(context),
        part: input.part,
        question_id: input.questionId,
        audio_url: input.audioUrl,
        test_type: input.testType ?? 'Practice',
      };
      appendOptional(body, 'prompt_text', input.promptText);
      appendOptional(body, 'test_code', input.testCode);
      appendOptional(body, 'transcript', input.transcript);

      return {
        method: 'POST',
        path: OPERATION_CATALOG['speaking.grading-json'].downstreamPath,
        headers: speakingIdentityHeaders(context),
        body,
      };
    },

    parseResponse(response): SpeakingGradeResponse {
      return parseSpeakingGradeResponse(response.body);
    },
  };
