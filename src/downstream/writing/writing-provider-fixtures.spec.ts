import { readdirSync } from 'node:fs';

import {
  fixtureDirectory,
  fixtureJson,
  fixtureStrings,
} from '../../../test/support/fixtures/json-fixtures';

// Every captured AI Writing body that survived the #1760 dead-capture
// cleanup. The responses legitimately carry Vietnamese provider feedback
// over synthetic essays, so the scrub contract targets identifying
// content instead of language: no email addresses, bearer/API tokens, or
// control characters in any fixture string.
const FIXTURES = readdirSync(fixtureDirectory('ai-writing')).filter((name) =>
  name.endsWith('.json'),
);

const IDENTIFYING =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|Bearer\s+\S+|\bsk-[A-Za-z0-9]{8,}/u;
// Control characters other than the whitespace escapes JSON text may hold.
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127)
      return true;
  }
  return false;
}

describe('captured AI Writing fixtures', () => {
  it('include the telemetry captures', () => {
    expect(FIXTURES).toEqual(
      expect.arrayContaining([
        'grade-task1.telemetry.capture.json',
        'grade-task2.telemetry.capture.json',
      ]),
    );
  });

  it.each(FIXTURES)('%s carries no identifying content', (name) => {
    const body: unknown = fixtureJson('ai-writing', name);
    const found = fixtureStrings(body);

    expect(
      found.filter(({ value }) => IDENTIFYING.test(value)).map((s) => s.path),
    ).toEqual([]);
    expect(
      found
        .filter(({ value }) => hasControlCharacter(value))
        .map((s) => s.path),
    ).toEqual([]);
  });
});
