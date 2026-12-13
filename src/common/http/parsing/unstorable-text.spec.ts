import { MAX_JSON_DEPTH } from '@/common/serialization/canonical-json';
import { containsUnstorableText } from './unstorable-text';

function nested(depth: number, leaf: unknown = 'leaf'): unknown {
  let value = leaf;
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
}

function nestedObject(depth: number, leaf: unknown = 'leaf'): unknown {
  let value = leaf;
  for (let level = 0; level < depth; level += 1) value = { next: value };
  return value;
}

describe('containsUnstorableText', () => {
  it('accepts a value nested exactly to the depth limit', () => {
    expect(containsUnstorableText(nested(MAX_JSON_DEPTH))).toBe(false);
    expect(containsUnstorableText(nestedObject(MAX_JSON_DEPTH))).toBe(false);
  });

  it('still finds unstorable text at the deepest accepted level', () => {
    expect(containsUnstorableText(nested(MAX_JSON_DEPTH, 'x\u0000'))).toBe(
      true,
    );
    expect(
      containsUnstorableText(nestedObject(MAX_JSON_DEPTH, 'x\u0000')),
    ).toBe(true);
    expect(
      containsUnstorableText(
        nested(MAX_JSON_DEPTH, JSON.parse('"\\ud800"') as string),
      ),
    ).toBe(true);
  });

  it('refuses a value deeper than the limit instead of exhausting the stack', () => {
    expect(containsUnstorableText(nested(MAX_JSON_DEPTH + 1))).toBe(true);
    expect(containsUnstorableText(nestedObject(MAX_JSON_DEPTH + 1))).toBe(true);
    expect(containsUnstorableText(nested(20_000))).toBe(true);
  });
});
