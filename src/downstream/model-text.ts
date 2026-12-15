import { contractViolation } from './contract-violation';

// Control and invisible characters carry no meaning in plain text a client
// renders, but can hide instructions or make text compare differently than it
// looks. This drops:
// - C0/C1 controls except tab, line feed and carriage return, which feedback
//   legitimately uses;
// - bidirectional controls, which make text read in a different order than it
//   is stored;
// - zero-width and format characters (zero-width space and non-joiner, word
//   joiner and invisible operators, deprecated formatting characters, the
//   byte-order mark, soft hyphen, Mongolian vowel separator and interlinear
//   annotation anchors) and Hangul fillers, which render as nothing;
// - the tag block (U+E0000-U+E007F), which can carry hidden text. Tag
//   characters are removed everywhere (#2058): a subdivision-flag emoji
//   degrades to U+1F3F4, because grading feedback is plain text that has no
//   legitimate flag sequence to preserve.
// ZWJ (U+200D) is handled separately below: it is kept only where it joins
// two emoji, and removed everywhere else. Variation selectors, skin-tone
// modifiers and U+2028/U+2029 are intentionally kept: they change how text
// renders visibly, or separate lines, rather than hiding content.
const CONTROL_CHARACTERS =
  /(?![\t\n\r])\p{Cc}|[\u061c\u00ad\u115f\u1160\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u206a-\u206f\u3164\uffa0\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

const ZERO_WIDTH_JOINER = '\u200d';
const EXTENDED_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

function isEmojiModifierOrSelector(codePoint: string): boolean {
  const value = codePoint.codePointAt(0);
  return (
    value === 0xfe0e ||
    value === 0xfe0f ||
    (value !== undefined && value >= 0x1f3fb && value <= 0x1f3ff)
  );
}

/** Whether the ZWJ at `index` joins two emoji, skipping skin tones and selectors. */
function joinsTwoEmoji(codePoints: readonly string[], index: number): boolean {
  let left = index - 1;
  while (left >= 0 && isEmojiModifierOrSelector(codePoints[left] ?? '')) {
    left -= 1;
  }
  let right = index + 1;
  while (
    right < codePoints.length &&
    isEmojiModifierOrSelector(codePoints[right] ?? '')
  ) {
    right += 1;
  }
  const leftCp = left >= 0 ? codePoints[left] : undefined;
  const rightCp = right < codePoints.length ? codePoints[right] : undefined;
  return (
    leftCp !== undefined &&
    rightCp !== undefined &&
    EXTENDED_PICTOGRAPHIC.test(leftCp) &&
    EXTENDED_PICTOGRAPHIC.test(rightCp)
  );
}

function stripZeroWidthJoiners(value: string): string {
  if (!value.includes(ZERO_WIDTH_JOINER)) {
    return value;
  }
  const codePoints = Array.from(value);
  return codePoints
    .filter(
      (codePoint, index) =>
        codePoint !== ZERO_WIDTH_JOINER || joinsTwoEmoji(codePoints, index),
    )
    .join('');
}

function cleanString(value: string): string {
  return stripZeroWidthJoiners(value.replace(CONTROL_CHARACTERS, ''));
}

/**
 * The deepest nesting a provider body may have. The captured responses nest
 * under ten levels; a body deeper than this is not a grading result, and
 * walking it recursively would exhaust the stack inside the byte limit.
 */
export const MAX_RESPONSE_DEPTH = 64;

function clean(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return cleanString(value);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (depth >= MAX_RESPONSE_DEPTH) {
    throw contractViolation(
      `response body is nested deeper than ${MAX_RESPONSE_DEPTH} levels`,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => clean(item, depth + 1));
  }
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const cleaned = cleanString(key);
    // Two keys that differ only by a control character would silently drop one.
    if (Object.hasOwn(copy, cleaned)) {
      throw contractViolation(
        'response body has keys that are the same once control characters are removed',
      );
    }
    Object.defineProperty(copy, cleaned, {
      value: clean(item, depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return copy;
}

/**
 * Refuses a body that holds a string longer than `maxLength`. For a response
 * whose public schema cannot publish a text limit, so the adapter enforces it
 * instead. Run it after `stripControlCharacters`, which bounds the nesting.
 */
export function assertTextWithinLimit(value: unknown, maxLength: number): void {
  if (typeof value === 'string') {
    if (value.length > maxLength) {
      throw contractViolation(`a text field exceeds ${maxLength} units`);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) assertTextWithinLimit(item, maxLength);
  } else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) {
      assertTextWithinLimit(item, maxLength);
    }
  }
}

/**
 * Returns a copy of a provider body with control and invisible characters
 * removed from every string and every key it holds. Numbers, booleans and
 * null pass through, so an adapter can clean the whole body once before it
 * reads a single field. A body nested deeper than `MAX_RESPONSE_DEPTH` is a
 * contract violation.
 */
export function stripControlCharacters(value: unknown): unknown {
  return clean(value, 0);
}
