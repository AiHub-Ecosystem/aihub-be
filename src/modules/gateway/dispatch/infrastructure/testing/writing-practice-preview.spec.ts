import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { MockAgent } from 'undici/index.js';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import {
  createMicroExerciseAdapter,
  createPracticeSessionExerciseAdapter,
} from '@/downstream/writing/writing-micro-exercises.adapters';
import { HttpOperationTransport } from '@/modules/gateway/dispatch/infrastructure/dispatcher/http-operation-dispatcher';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { fakeWritingPracticeRouting } from './writing-practice-routing.fake';

const production = 'https://writing.test';
const dev = 'https://writing-dev.test';
const previewOrganization = 'org_wispace_qa';
const secondPreviewOrganization = 'org_partner_qa';
const practice = createPracticeSessionExerciseAdapter.operation;
const standalone = createMicroExerciseAdapter.operation;

const selection = {
  topic: 'Environment',
  writing_task: 2,
  criterion: 'coherence_cohesion',
  error_code: 'CC03',
} as const;

function fixture(name: string): string {
  return readFileSync(resolve('test/fixtures/ai-writing', name), 'utf8');
}

describe('Writing practice session preview upstream', () => {
  it.each([
    [
      'first pilot Organization',
      'sandbox',
      previewOrganization,
      practice,
      true,
      dev,
    ],
    [
      'second pilot Organization',
      'sandbox',
      secondPreviewOrganization,
      practice,
      true,
      dev,
    ],
    ['disabled', 'sandbox', previewOrganization, practice, false, production],
    ['other Organization', 'sandbox', 'org_other', practice, true, production],
    [
      'Production',
      'production',
      previewOrganization,
      practice,
      true,
      production,
    ],
    [
      'standalone',
      'sandbox',
      previewOrganization,
      standalone,
      true,
      production,
    ],
  ] as const)(
    'routes the %s request with the selected upstream credential',
    async (_label, environment, organizationId, operation, enabled, origin) => {
      const agent = new MockAgent();
      agent.disableNetConnect();
      const breakers = new DownstreamCircuitBreakers();
      try {
        const http = new DownstreamHttpClient(
          { 'ai-writing': production, 'ai-writing-practice-preview': dev },
          agent,
        );
        const transport = new HttpOperationTransport(
          http,
          [createPracticeSessionExerciseAdapter, createMicroExerciseAdapter],
          breakers,
          undefined,
          {
            organizationIds: new Set(
              enabled ? [previewOrganization, secondPreviewOrganization] : [],
            ),
            previewTokenIssuer: { mint: async () => 'preview-fixture' },
            routing: fakeWritingPracticeRouting(),
          },
        );

        const path =
          operation === practice
            ? '/v3/create-micro-exercise'
            : '/v2/create-micro-exercise';
        const response = fixture(
          operation === practice
            ? 'micro-session-v3-gap-filling.response.json'
            : 'micro-gap_filling.response.json',
        );
        agent
          .get(origin)
          .intercept({
            method: 'POST',
            path,
            // ADR-0289: only Writing Dev receives a bearer credential.
            headers: (headers: Record<string, string>) =>
              origin === dev
                ? headers['authorization'] === 'Bearer preview-fixture'
                : headers['authorization'] === undefined,
          })
          .reply(200, response);
        const context = createRequestContext({
          requestId: 'req-preview',
          receivedAt: new Date(),
          deadlineMs: 5_000,
          organizationId,
          environment,
          userId: 'learner_qa',
          identityMode: 'declared_id',
          scopes: ['writing.exercise'],
        });
        const prepared =
          operation === practice
            ? await transport.prepare(
                practice,
                {
                  ...selection,
                  session_id: '11111111-1111-4111-8111-111111111111',
                  exercise_index: 2,
                },
                context,
              )
            : await transport.prepare(
                standalone,
                {
                  ...selection,
                  prompt: 'Describe an environmental challenge.',
                  question_type: 'agree_disagree',
                  comments: [
                    { quote: 'synthetic', explanation: 'synthetic example' },
                  ],
                },
                context,
              );

        const result = await prepared.send({
          deadlineMs: 5_000,
          signal: context.signal,
          onResponseReceived: () => undefined,
        });
        expect(result.operation).toBe(operation);
        agent.assertNoPendingInterceptors();
      } finally {
        breakers.onApplicationShutdown();
        await agent.close();
      }
    },
  );
});
