import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { AppError } from '@/common/errors/app-error';
import { parseSpeakingV2PartResult } from '@/downstream/speaking/speaking-v2-part-response.adapter';
import { parseSpeakingV2QuestionResult } from '@/downstream/speaking/speaking-v2-question-response.adapter';
import { parseQuestionFieldsV2 } from '@/modules/speaking/grading/presentation/fastify-speaking-multipart.support';

import {
  CAPACITY_RESPONSE_ID,
  SPEAKING_QUESTION_FIELDS,
} from './support/capacity-benchmark-utils.mjs';
import {
  partGradingResponse,
  questionGradingResponse,
} from './support/part-grading-response.mjs';

// The stages still complete when the gateway refuses every request of a route,
// so the harness's own payloads are held to the gateway's rules here.
describe('capacity benchmark Speaking payloads', () => {
  const fixture = (name: string) =>
    readFileSync(
      resolve(__dirname, '../../../test/fixtures/ai-speaking', name),
      'utf8',
    );

  it('seeds the response the load generator asks to grade', () => {
    const seed = readFileSync(
      resolve(__dirname, 'runner/capacity-benchmark-seed.mjs'),
      'utf8',
    );

    expect(seed).toContain(`'${CAPACITY_RESPONSE_ID}'`);
  });

  it('sends question fields the gateway accepts', () => {
    expect(() =>
      parseQuestionFieldsV2(
        new Map(Object.entries(SPEAKING_QUESTION_FIELDS)),
        (reason) =>
          new AppError({
            code: 'INVALID_REQUEST',
            message: reason,
            retryable: false,
          }),
      ),
    ).not.toThrow();
  });

  it('answers a question grading with a result the gateway accepts', () => {
    const response = questionGradingResponse(
      fixture('grading-v2-question-post.200.json'),
      fixture('grading-v2-error-priority.provider-sample.json'),
    );

    expect(() =>
      parseSpeakingV2QuestionResult(JSON.parse(response)),
    ).not.toThrow();
  });

  it('answers a Part grading with a result the gateway accepts', () => {
    const response = partGradingResponse(
      fixture('grading-v2-part-post.200.json'),
      fixture('grading-v2-error-priority.provider-sample.json'),
      '{"part_result_id":"prt-victim-1-2","part":1}',
    );
    const result = parseSpeakingV2PartResult(JSON.parse(response));

    expect(result.meta.part_result_id).toBe('prt-victim-1-2');
  });
});
