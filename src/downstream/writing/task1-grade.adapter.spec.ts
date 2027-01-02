import type { UserIdentityMode } from '@/common/request-context/request-context';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { GradeTask1Request } from '@/contracts/writing/grading';
import { fixtureJson } from '../../../test/support/fixtures/json-fixtures';
import { task1GradeAdapter } from './task1-grade.adapter';

function fixture(name: string): unknown {
  return fixtureJson('ai-writing', name);
}

function requestContext(identityMode: UserIdentityMode) {
  return createRequestContext({
    requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
    receivedAt: new Date('2026-09-07T00:00:00.000Z'),
    deadlineMs: 60_000,
    organizationId: 'org_acme',
    apiKeyId: 'ak-dev',
    userId: 'user-dev',
    identityMode,
    scopes: ['writing.grade'],
  });
}

describe('task1GradeAdapter', () => {
  it.each(['declared_id', 'signed_assertion'] satisfies UserIdentityMode[])(
    'renames image_url to url and chart_type to topic and sends %s identity headers without leaking identity fields into the body',
    (identityMode) => {
      const input: GradeTask1Request = {
        question: 'Describe the chart',
        image_url: 'https://example.com/chart.png',
        chart_type: 'Bar Chart',
        essay: 'A long enough essay.',
      };
      const originalInput = structuredClone(input);

      const result = task1GradeAdapter.buildRequest(
        input,
        requestContext(identityMode),
      );

      expect(result).toEqual({
        method: 'POST',
        path: '/v1/grading-feedback-task1',
        headers: {
          'x-aihub-organization-id': 'org_acme',
          'x-aihub-user-id': 'user-dev',
          'x-aihub-user-identity-mode': identityMode,
        },
        body: {
          question: 'Describe the chart',
          url: 'https://example.com/chart.png',
          topic: 'Bar Chart',
          essay: 'A long enough essay.',
        },
        contentType: 'application/json',
      });
      expect(input).toEqual(originalInput);
      expect(result.body).not.toHaveProperty('organizationId');
      expect(result.body).not.toHaveProperty('userId');
      expect(result.body).not.toHaveProperty('organization_id');
      expect(result.body).not.toHaveProperty('user_id');
    },
  );

  it('delegates response parsing to the shared grading parser on the real fixture', () => {
    const result = task1GradeAdapter.parseResponse({
      status: 200,
      headers: {},
      body: fixture('grade-task1.response.json'),
    });

    expect(result.overall_band).toBe(7);
    expect(result.criteria[0]?.id).toBe('task_achievement');
  });

  it('maps an unreadable image to INVALID_REQUEST without the provider text', () => {
    const { response } = fixtureJson(
      'ai-writing',
      'assistant_t1_422_image_unreadable.capture.json',
    ) as { response: { status_code: number; body: Record<string, unknown> } };

    expect(
      task1GradeAdapter.parseError?.(response.status_code, response.body),
    ).toEqual({
      code: 'INVALID_REQUEST',
      message: 'Writing request was refused by the AI service',
      retryable: false,
    });
  });

  it.each([
    [422, { error_code: 'unprocessable_entity' }],
    [422, null],
    [500, { error_code: 'image_unreadable' }],
  ])(
    'leaves other provider failures to the status mapping: %s %j',
    (status, body) => {
      expect(task1GradeAdapter.parseError?.(status, body)).toBeUndefined();
    },
  );
});
