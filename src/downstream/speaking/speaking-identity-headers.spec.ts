import { Blob } from 'node:buffer';

import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { speakingGradingJsonAdapter } from './speaking-grading-json.adapter';
import { speakingGradingAdapter } from './speaking-grading.adapter';
import {
  SPEAKING_SANDBOX_ORGANIZATION_NAMESPACE,
  speakingSandboxOrganizationId,
} from './speaking-identity-headers';
import {
  speakingV2PartGetAdapter,
  speakingV2PartGradingAdapter,
  speakingV2QuestionGradingAdapter,
  speakingV2ResponseGetAdapter,
  speakingV2TestGetAdapter,
  speakingV2TestGradingAdapter,
} from './speaking-v2.adapters';

const audio = {
  blob: new Blob(['synthetic audio']),
  filename: 'answer.wav',
  contentType: 'audio/wav',
};

function contextIn(environment: AihubEnvironment) {
  return createRequestContext({
    requestId: 'req_01M2MNRPCGCT96P54KDBE82MH7',
    receivedAt: new Date(),
    deadlineMs: 5_000,
    organizationId: 'org_acme',
    environment,
    userId: 'student-1',
    identityMode: 'declared_id',
    scopes: [],
  });
}

const question = { audio, part: 1, questionId: 'q1' } as const;

// Every Speaking operation: one that kept the plain Organization ID would
// write or read Sandbox data in the Production learner's records.
const OPERATIONS = [
  [
    'v1 grading',
    (environment: AihubEnvironment) =>
      speakingGradingAdapter.buildRequest(question, contextIn(environment)),
  ],
  [
    'v1 JSON grading',
    (environment: AihubEnvironment) =>
      speakingGradingJsonAdapter.buildRequest(
        { audioUrl: 'https://audio.test/a.wav', part: 1, questionId: 'q1' },
        contextIn(environment),
      ),
  ],
  [
    'question grading',
    (environment: AihubEnvironment) =>
      speakingV2QuestionGradingAdapter.buildRequest(
        question,
        contextIn(environment),
      ),
  ],
  [
    'Part grading',
    (environment: AihubEnvironment) =>
      speakingV2PartGradingAdapter.buildRequest(
        { part_result_id: 'part-1' },
        contextIn(environment),
      ),
  ],
  [
    'Test grading',
    (environment: AihubEnvironment) =>
      speakingV2TestGradingAdapter.buildRequest(
        { test_id: 'test-1', part_result_ids: ['part-1'] },
        contextIn(environment),
      ),
  ],
  [
    'response read',
    (environment: AihubEnvironment) =>
      speakingV2ResponseGetAdapter.buildRequest(
        { response_id: 'response-1' },
        contextIn(environment),
      ),
  ],
  [
    'Part read',
    (environment: AihubEnvironment) =>
      speakingV2PartGetAdapter.buildRequest(
        { part_result_id: 'part-1' },
        contextIn(environment),
      ),
  ],
  [
    'Test read',
    (environment: AihubEnvironment) =>
      speakingV2TestGetAdapter.buildRequest(
        { test_id: 'test-1' },
        contextIn(environment),
      ),
  ],
] as const;

describe('Speaking Organization header', () => {
  it.each(OPERATIONS)(
    '%s sends the Organization ID unchanged in Production',
    (_name, build) => {
      expect(build('production').headers).toEqual({
        'x-aihub-organization-id': 'org_acme',
        'x-aihub-user-id': 'student-1',
        'x-aihub-user-identity-mode': 'declared_id',
      });
    },
  );

  it.each(OPERATIONS)(
    '%s sends the Sandbox Organization ID and the same End-User in Sandbox',
    (_name, build) => {
      expect(build('sandbox').headers).toEqual({
        'x-aihub-organization-id': speakingSandboxOrganizationId('org_acme'),
        'x-aihub-user-id': 'student-1',
        'x-aihub-user-identity-mode': 'declared_id',
      });
    },
  );
});

describe('speakingSandboxOrganizationId', () => {
  it('is pinned: changing the namespace makes stored Sandbox results unreadable (ADR-0140)', () => {
    expect(SPEAKING_SANDBOX_ORGANIZATION_NAMESPACE).toBe(
      'dda3af16-34a6-4550-803d-a1c5b963707c',
    );
    expect(speakingSandboxOrganizationId('org_acme')).toBe(
      '95151817-ee76-5529-9497-5126b24a6b65',
    );
  });

  it('separates Organizations and is a UUID the provider accepts', () => {
    expect(speakingSandboxOrganizationId('org_a')).not.toBe(
      speakingSandboxOrganizationId('org_A'),
    );
    expect(
      speakingSandboxOrganizationId('org_01J8QK3M7XW2P5NRTVA9BCDEFG'),
    ).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
