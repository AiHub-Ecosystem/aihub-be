import { Logger } from '@nestjs/common';

import type { ErrorEnvelope } from '@/common/errors/error-envelope';
import {
  DETAILS_LIMIT,
  DIAGNOSTIC_LIMIT,
} from '@/common/http/parsing/validation-failure-report';
import {
  GradedRequestChainHarness,
  fixture,
  longWritingExerciseRequest,
  microExerciseRequest,
} from '../../../../../test/support/gateway/graded-request-chain.spec-support';

// #1213: the real body parser and exception filter, over HTTP. A property name
// is caller input like any value, and the operator log is plaintext.

const MARKER = 'private-marker';
const CREDENTIAL_KEY = `https://${MARKER}:secret@host.example/?token=${MARKER}`;
const LEVELS = ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const;

describe('invalid request diagnostics over HTTP', () => {
  const harness = new GradedRequestChainHarness();
  let written: unknown[][];
  let stdout: string[];

  beforeAll(() => harness.init());
  afterAll(() => harness.close());
  beforeEach(() => {
    harness.reset();
    written = [];
    stdout = [];
    for (const level of LEVELS) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...line: unknown[]) => {
          written.push(line);
        });
    }
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
  });
  afterEach(() => jest.restoreAllMocks());

  function diagnosticLine(): Record<string, unknown> {
    const line = written
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry['event'] === 'invalid_request');
    if (line === undefined) throw new Error('no invalid_request line');
    return line;
  }

  function diagnostic(): {
    paths: { path: string; reason: string }[];
    truncated?: boolean;
  } {
    return JSON.parse(String(diagnosticLine()['diagnostic'])) as ReturnType<
      typeof diagnostic
    >;
  }

  async function post(url: string, payload: object) {
    const response = await harness.app.inject({
      method: 'POST',
      url,
      headers: { 'idempotency-key': 'invalid-request-diagnostic' },
      payload,
    });
    return { response, error: response.json<ErrorEnvelope>().error };
  }

  it('keeps caller text out of the log of an unauthenticated route', async () => {
    const { response, error } = await post('/v1/auth/login', {
      email: `${MARKER}@example.com`,
      password: 7,
      [MARKER]: MARKER,
      [CREDENTIAL_KEY]: { [MARKER]: MARKER },
    });

    expect(response.statusCode).toBe(400);
    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.details).toBeUndefined();
    expect(response.body).not.toContain(MARKER);
    expect(JSON.stringify(written) + stdout.join('')).not.toContain(MARKER);
    expect(diagnostic().paths).toEqual(
      expect.arrayContaining([
        { path: '/*', reason: 'ObjectAdditionalProperties' },
        { path: '/password', reason: 'String' },
      ]),
    );
  });

  it('names nested failures to an authenticated caller but not to the log', async () => {
    const { response, error } = await post(
      '/v2/ielts/writing/micro-exercises',
      {
        ...microExerciseRequest,
        comments: [
          { quote: 'She go.', explanation: 7, [MARKER]: MARKER },
          { quote: MARKER, explanation: 'ok', [CREDENTIAL_KEY]: 1 },
        ],
      },
    );

    expect(response.statusCode).toBe(400);
    expect(error.details).toMatchObject({
      '/comments/0/explanation': 'Expected string',
      [`/comments/0/${MARKER}`]: 'Unexpected property',
      [`/comments/1/${CREDENTIAL_KEY.replaceAll('/', '~1')}`]:
        'Unexpected property',
    });
    expect(JSON.stringify(written) + stdout.join('')).not.toContain(MARKER);
    expect(diagnostic()).toEqual({
      paths: expect.arrayContaining([
        { path: '/comments/0/*', reason: 'ObjectAdditionalProperties' },
        { path: '/comments/0/explanation', reason: 'String' },
        { path: '/comments/1/*', reason: 'ObjectAdditionalProperties' },
      ]) as unknown,
    });
  });

  it.each([
    {
      name: 'micro exercise with 1,000 empty comments',
      url: '/v2/ielts/writing/micro-exercises',
      payload: {
        ...microExerciseRequest,
        comments: Array.from({ length: 1_000 }, () => ({})),
      },
    },
    {
      name: 'long exercise with 1,000 empty errors',
      url: '/v2/ielts/writing/long-writing-exercises',
      payload: {
        ...longWritingExerciseRequest,
        errors: Array.from({ length: 1_000 }, () => ({})),
      },
    },
    {
      name: 'body with 200 long unknown names',
      url: '/v2/ielts/writing/micro-exercises',
      payload: Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [
          `${MARKER}-${index}-${'é'.repeat(100)}`,
          index,
        ]),
      ),
    },
  ])(
    'bounds the diagnostic, the log line and the response of a $name',
    async ({ url, payload }) => {
      // No downstream reply is registered, so a dispatch would not answer 400.
      const { response, error } = await post(url, payload);

      expect(response.statusCode).toBe(400);
      expect(error.code).toBe('INVALID_REQUEST');
      expect(diagnostic().paths.length).toBeLessThanOrEqual(
        DIAGNOSTIC_LIMIT.entries,
      );
      expect(diagnostic().truncated).toBe(true);
      expect(
        Buffer.byteLength(JSON.stringify(diagnosticLine())),
      ).toBeLessThanOrEqual(DIAGNOSTIC_LIMIT.bytes + 512);
      expect(error.details?.['truncated']).toEqual(expect.any(String));
      expect(Object.keys(error.details ?? {}).length).toBeLessThanOrEqual(
        DETAILS_LIMIT.entries + 1,
      );
      expect(Buffer.byteLength(response.body)).toBeLessThanOrEqual(
        DETAILS_LIMIT.bytes + 512,
      );
    },
  );

  it('still serves a valid body', async () => {
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
      .reply(200, fixture('micro-multiple_choice_single.response.json'));

    const { response } = await post(
      '/v2/ielts/writing/micro-exercises',
      microExerciseRequest,
    );

    expect(response.statusCode).toBe(200);
  });
});
