import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { isRecord } from '@/common/is-record';
import type {
  GradeResponse,
  GradeTask1Request,
} from '@/contracts/writing/grading';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import type {
  DownstreamErrorHint,
  DownstreamRequest,
} from '@/downstream/downstream.types';
import { requiredDownstreamIdentityHeaders } from '@/downstream/identity-headers';
import { parseGradeResponse } from './grade-response.adapter';

export const task1GradeAdapter: DownstreamAdapterFor<'writing.task1.grade'> = {
  operation: 'writing.task1.grade',
  downstream: 'ai-writing',

  buildRequest(input: GradeTask1Request, context): DownstreamRequest {
    return {
      method: 'POST',
      path: OPERATION_CATALOG['writing.task1.grade'].downstreamPath,
      headers: requiredDownstreamIdentityHeaders(context),
      body: {
        question: input.question,
        // Downstream calls the chart type `topic` and the image `url`.
        topic: input.chart_type,
        essay: input.essay,
        url: input.image_url,
      },
      contentType: 'application/json',
    };
  },

  parseResponse(response): GradeResponse {
    return parseGradeResponse(response.body);
  },

  parseError(status, body): DownstreamErrorHint | undefined {
    return status === 422 &&
      isRecord(body) &&
      body['error_code'] === 'image_unreadable'
      ? {
          code: 'INVALID_REQUEST',
          message: 'Writing request was refused by the AI service',
          retryable: false,
        }
      : undefined;
  },
};
