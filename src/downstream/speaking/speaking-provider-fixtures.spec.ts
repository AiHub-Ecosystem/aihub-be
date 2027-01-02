import { readdirSync } from 'node:fs';

import {
  fixtureDirectory,
  fixtureJson,
  fixtureStrings,
} from '../../../test/support/fixtures/json-fixtures';

// Every captured AI Speaking body: the success fixture and the failure
// captures (#247). They are scrubbed by hand; this keeps them scrubbed.
const CAPTURES = readdirSync(fixtureDirectory('ai-speaking')).filter((name) =>
  /^grading.*\.json$/.test(name),
);

// Vietnamese letters outside ASCII: provider feedback and anything a
// candidate said in Vietnamese.
const VIETNAMESE = /[À-ỹ]/;

describe('captured AI Speaking fixtures', () => {
  it('include the failure captures', () => {
    expect(CAPTURES).toEqual(
      expect.arrayContaining([
        'grading-no-speech.200.json',
        'grading-convert-audio.500.json',
        'grading-empty-audio.400.json',
      ]),
    );
  });

  it.each(CAPTURES)(
    '%s carries no Vietnamese text and no transcript',
    (name) => {
      const body: unknown = fixtureJson('ai-speaking', name);
      const found = fixtureStrings(body);

      expect(
        found.filter(({ value }) => VIETNAMESE.test(value)).map((s) => s.path),
      ).toEqual([]);
      expect(
        found
          .filter(
            ({ path }) =>
              /\.(text|word|letters|phone|sentence)$/.test(path) ||
              path.endsWith('_vi'),
          )
          .filter(({ value }) => value !== '[redacted]')
          .map((s) => s.path),
      ).toEqual([]);
    },
  );
});

// Micro-exercise captures (#2778) keep the exercise text, because a model wrote
// it from synthetic input. Links, model names and messages must stay scrubbed.
const MICRO_EXERCISE_TYPES = [
  'four_three_two',
  'guided_speaking_3_stage',
  'guided_speaking_speak_only',
  'pron_listen_repeat',
  'pron_make_sentence',
  'pron_minimal_pairs',
  'pron_read_aloud',
  'shadowing',
];
const MICRO_EXERCISE_CAPTURES = readdirSync(
  fixtureDirectory('ai-speaking'),
).filter((name) => /^micro-exercise-.*\.json$/.test(name));

describe('captured AI Speaking micro-exercise fixtures', () => {
  it.each(MICRO_EXERCISE_TYPES)('hold a %s exercise', (type) => {
    expect(
      fixtureJson('ai-speaking', `micro-exercise-${type}.200.json`),
    ).toMatchObject({ status: 'success', data: { meta: { type } } });
  });

  it.each(MICRO_EXERCISE_CAPTURES)(
    '%s carries no real audio link, model name or error message',
    (name) => {
      const found = fixtureStrings(fixtureJson('ai-speaking', name));

      expect(
        found
          .filter(
            ({ path, value }) =>
              (path.endsWith('.audio_url') &&
                !/\/audio\/0{60}\d{4}\.mp3$/.test(value)) ||
              (/\.(model|prompt_version|message)$/.test(path) &&
                value !== '[redacted]'),
          )
          .map((s) => s.path),
      ).toEqual([]);
    },
  );
});
