import type { UserIdentityMode } from '@/common/request-context/request-context';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { GradeTask2Request } from '@/contracts/writing/grading';
import { fixtureJson } from '../../../test/support/fixtures/json-fixtures';
import { task2GradeAdapter } from './task2-grade.adapter';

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

describe('task2GradeAdapter', () => {
  it.each(['declared_id', 'signed_assertion'] satisfies UserIdentityMode[])(
    'forwards question, topic, and essay with %s identity headers and without an image url or body identity fields',
    (identityMode) => {
      const input: GradeTask2Request = {
        question: 'Discuss remote work',
        topic: 'education',
        essay: 'A long enough essay.',
      };
      const originalInput = structuredClone(input);

      const result = task2GradeAdapter.buildRequest(
        input,
        requestContext(identityMode),
      );

      expect(result).toEqual({
        method: 'POST',
        path: '/v1/grading-feedback-task2',
        headers: {
          'x-aihub-organization-id': 'org_acme',
          'x-aihub-user-id': 'user-dev',
          'x-aihub-user-identity-mode': identityMode,
        },
        body: {
          question: 'Discuss remote work',
          topic: 'education',
          essay: 'A long enough essay.',
        },
        contentType: 'application/json',
      });
      expect(input).toEqual(originalInput);
      expect(result.body).not.toHaveProperty('image_url');
      expect(result.body).not.toHaveProperty('url');
      expect(result.body).not.toHaveProperty('organizationId');
      expect(result.body).not.toHaveProperty('userId');
      expect(result.body).not.toHaveProperty('organization_id');
      expect(result.body).not.toHaveProperty('user_id');
    },
  );

  it('delegates response parsing to the shared grading parser, using the task_response criterion', () => {
    const result = task2GradeAdapter.parseResponse({
      status: 200,
      headers: {},
      body: fixture('grade-task2.response.json'),
    });

    expect(result.criteria[0]?.id).toBe('task_response');
  });
});
