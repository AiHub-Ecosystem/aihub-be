import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type {
  GradeResponse,
  GradeTask2Request,
} from '@/contracts/writing/grading';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import type { DownstreamRequest } from '@/downstream/downstream.types';
import { requiredDownstreamIdentityHeaders } from '@/downstream/identity-headers';
import { parseGradeResponse } from './grade-response.adapter';

export const task2GradeAdapter: DownstreamAdapterFor<'writing.task2.grade'> = {
  operation: 'writing.task2.grade',
  downstream: 'ai-writing',

  buildRequest(input: GradeTask2Request, context): DownstreamRequest {
    return {
      method: 'POST',
      path: OPERATION_CATALOG['writing.task2.grade'].downstreamPath,
      headers: requiredDownstreamIdentityHeaders(context),
      body: {
        question: input.question,
        topic: input.topic,
        essay: input.essay,
      },
      contentType: 'application/json',
    };
  },

  parseResponse(response): GradeResponse {
    return parseGradeResponse(response.body);
  },
};
