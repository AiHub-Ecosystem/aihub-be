import { Blob } from 'node:buffer';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import {
  captureIdentityError,
  createIdentityContext,
} from '../../../test/support/downstream/identity-context.spec-support';
import { fixtureJson } from '../../../test/support/fixtures/json-fixtures';
import { speakingGradingJsonAdapter } from './speaking-grading-json.adapter';
import {
  parseSpeakingGradingError,
  speakingGradingAdapter,
} from './speaking-grading.adapter';

function capture(name: string): unknown {
  return fixtureJson('ai-speaking', name);
}

const audio = {
  blob: new Blob(['synthetic audio']),
  filename: 'answer.wav',
  contentType: 'audio/wav',
};

function expectBothTransportsToReject(
  identity: ReturnType<typeof createIdentityContext>,
  code: string,
): void {
  const actions = [
    () =>
      speakingGradingAdapter.buildRequest(
        { audio, part: 1, questionId: 'q1' },
        identity,
      ),
    () =>
      speakingGradingJsonAdapter.buildRequest(
        {
          audioUrl: 'https://s3.wispace.app/audio.wav',
          part: 1,
          questionId: 'q1',
        },
        identity,
      ),
  ];
  for (const action of actions) {
    expect(captureIdentityError(action)).toMatchObject({ code });
  }
}

describe('Speaking identity headers', () => {
  it('fails closed for a missing Organization on both transports', () => {
    expect.assertions(2);
    expectBothTransportsToReject(
      createIdentityContext('same-user', null),
      'INTERNAL_ERROR',
    );
  });

  it('fails closed for a blank Organization on both transports', () => {
    expect.assertions(2);
    expectBothTransportsToReject(
      createIdentityContext('same-user', '  '),
      'INTERNAL_ERROR',
    );
  });

  it.each([
    ['without the org_ prefix', 'acme'],
    ['with a suffix that starts outside the issued alphabet', 'org_!acme'],
    ['with a space', 'org_acme corp'],
  ])(
    'fails closed for an Organization ID %s on both transports',
    (_name, organizationId) => {
      expect.assertions(2);
      expectBothTransportsToReject(
        createIdentityContext('same-user', organizationId),
        'INTERNAL_ERROR',
      );
    },
  );
  it('fails closed for a missing End-User ID on both transports', () => {
    expect.assertions(2);
    expectBothTransportsToReject(
      createIdentityContext(undefined, 'org_first'),
      'USER_IDENTITY_REQUIRED',
    );
  });

  it('fails closed for a blank End-User ID on both transports', () => {
    expect.assertions(2);
    expectBothTransportsToReject(
      createIdentityContext('  ', 'org_first'),
      'USER_IDENTITY_REQUIRED',
    );
  });

  it('fails closed for a missing identity mode on both transports', () => {
    expect.assertions(2);
    expectBothTransportsToReject(
      createIdentityContext('same-user', 'org_first', null),
      'INTERNAL_ERROR',
    );
  });
});

describe('parseSpeakingGradingError', () => {
  it('names the captured unreadable-audio failure as a non-retryable client error', () => {
    const hint = parseSpeakingGradingError(
      500,
      capture('grading-convert-audio.500.json'),
    );

    expect(hint).toMatchObject({
      code: 'AUDIO_UNREADABLE',
      retryable: false,
    });
    expect(typeof hint?.message).toBe('string');
    expect(hint?.message).not.toContain('error_convert_audio');
  });

  it('names only a code the operation catalog publishes for this route', () => {
    const hint = parseSpeakingGradingError(
      500,
      capture('grading-convert-audio.500.json'),
    );

    expect(
      OPERATION_CATALOG['speaking.grading'].namedDownstreamErrors,
    ).toContain(hint?.code);
  });

  it.each([
    [
      'a 500 without the marker',
      500,
      { detail: 'Grading pipeline failed: [error_database] write failed' },
    ],
    [
      'the captured empty-audio 400',
      400,
      capture('grading-empty-audio.400.json'),
    ],
    [
      'the marker on a non-5xx status',
      400,
      capture('grading-convert-audio.500.json'),
    ],
    ['a body that is not JSON', 500, undefined],
    ['a detail that is not text', 500, { detail: ['[error_convert_audio]'] }],
  ])('leaves %s to the status mapping', (_name, status, body) => {
    expect(parseSpeakingGradingError(status, body)).toBeUndefined();
  });
});
