import { AppError } from '@/common/errors/app-error';
import {
  MAX_RESPONSE_DEPTH,
  assertTextWithinLimit,
  stripControlCharacters,
} from './model-text';

const RLO = String.fromCodePoint(0x202e);
const RLI = String.fromCodePoint(0x2067);

function nested(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
}

function nestedObject(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let level = 0; level < depth; level += 1) value = { next: value };
  return value;
}

describe('stripControlCharacters', () => {
  it('drops C0, C1 and bidirectional controls but keeps tab, newline and carriage return', () => {
    expect(
      stripControlCharacters(
        'a\u0000b\u0007c\u001fd\u007fe\u0085f' + RLO + 'g' + RLI + 'h',
      ),
    ).toBe('abcdefgh');
    expect(stripControlCharacters('line\r\n\tnext')).toBe('line\r\n\tnext');
  });

  it('drops Arabic and left/right mark Bidi_Control characters', () => {
    expect(stripControlCharacters('\u061c\u200e\u200f')).toBe('');
  });

  it('leaves ordinary text, including Vietnamese and emoji, unchanged', () => {
    const text = 'Bài viết có bố cục rõ ràng 👍 — đạt band 6.5';

    expect(stripControlCharacters(text)).toBe(text);
  });

  it('drops invisible zero-width, format, filler and tag characters in values and keys', () => {
    const codePoints = [
      0x200b, 0x200c, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x206a, 0x206f,
      0xfeff, 0x00ad, 0x180e, 0xfff9, 0xfffb, 0x115f, 0x1160, 0x3164, 0xffa0,
      0xe0001, 0xe0067, 0xe007f,
    ];
    for (const codePoint of codePoints) {
      const ch = String.fromCodePoint(codePoint);
      expect(stripControlCharacters(`a${ch}b`)).toBe('ab');
      expect(stripControlCharacters({ [`a${ch}b`]: 1 })).toEqual({ ab: 1 });
    }
  });

  it('keeps a ZWJ that joins emoji, including past a skin-tone modifier, and drops it in plain text', () => {
    const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
    const astronaut = '\u{1f469}\u{1f3fd}\u200d\u{1f680}';

    expect(stripControlCharacters(family)).toBe(family);
    expect(stripControlCharacters(astronaut)).toBe(astronaut);
    expect(stripControlCharacters({ [family]: 1 })).toEqual({ [family]: 1 });
    expect(stripControlCharacters('a\u200db')).toBe('ab');
    expect(stripControlCharacters('\u200dab\u200d')).toBe('ab');
  });

  it('drops tag characters, degrading a subdivision flag to the bare flag', () => {
    const england =
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}';

    expect(stripControlCharacters(england)).toBe('\u{1f3f4}');
  });

  it('keeps variation selectors and skin-tone modifiers', () => {
    const text = '\u263a\ufe0f \u{1f44d}\u{1f3fd}';

    expect(stripControlCharacters(text)).toBe(text);
  });

  it('cleans every string and every key in a nested body and keeps other values', () => {
    const cleaned = stripControlCharacters({
      'k\u0007ey': ['x\u0007', { ['in' + RLO + 'ner']: 'y\u0000' }],
      band: 6.5,
      done: true,
      nothing: null,
    });

    expect(cleaned).toEqual({
      key: ['x', { inner: 'y' }],
      band: 6.5,
      done: true,
      nothing: null,
    });
    expect(Object.getOwnPropertyDescriptor(cleaned, 'band')).toMatchObject({
      enumerable: true,
      configurable: true,
      writable: true,
    });
  });

  it('accepts a body nested exactly to the depth limit', () => {
    expect(() =>
      stripControlCharacters(nested(MAX_RESPONSE_DEPTH)),
    ).not.toThrow();
  });

  it('refuses a deeper body as a contract violation instead of exhausting the stack', () => {
    for (const value of [
      nested(MAX_RESPONSE_DEPTH + 1),
      nestedObject(MAX_RESPONSE_DEPTH + 1),
    ]) {
      let thrown: unknown;
      try {
        stripControlCharacters(value);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(AppError);
      expect(thrown).toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        diagnostic: `response body is nested deeper than ${MAX_RESPONSE_DEPTH} levels`,
      });
    }
  });
});

describe('assertTextWithinLimit', () => {
  it('accepts text up to the limit at any depth, and ignores keys and non-strings', () => {
    expect(() =>
      assertTextWithinLimit(
        { ['k'.repeat(50)]: ['x'.repeat(10), { deep: 'y'.repeat(10) }], n: 99 },
        10,
      ),
    ).not.toThrow();
  });

  it('refuses a longer string as a contract violation that does not echo it', () => {
    let thrown: unknown;
    try {
      assertTextWithinLimit({ list: ['ok', 'secret'.repeat(5)] }, 10);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppError);
    expect(thrown).toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      diagnostic: 'a text field exceeds 10 units',
    });
    const logged =
      thrown instanceof AppError
        ? `${thrown.message} ${thrown.diagnostic}`
        : '';
    expect(logged).not.toContain('secret');
  });

  it('accepts exactly the configured limit', () => {
    expect(() => assertTextWithinLimit('x'.repeat(4_000), 4_000)).not.toThrow();
  });
});

describe('stripControlCharacters key collisions', () => {
  it('refuses keys that become the same key once cleaned, rather than dropping one', () => {
    let thrown: unknown;
    try {
      stripControlCharacters({ AB: 1, 'A\u0007B': 2 });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppError);
    expect(thrown).toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      diagnostic:
        'response body has keys that are the same once control characters are removed',
    });
  });

  it('keeps distinct keys that stay distinct once cleaned', () => {
    expect(stripControlCharacters({ AB: 1, 'A\u0007C': 2 })).toEqual({
      AB: 1,
      AC: 2,
    });
  });
});

describe('stripControlCharacters __proto__ keys', () => {
  it('keeps a __proto__ key as an own property instead of invoking the setter', () => {
    const cleaned = stripControlCharacters(
      JSON.parse('{"__proto__":{"polluted":true},"a":1}'),
    );

    expect(Object.hasOwn(cleaned as object, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
    expect(Object.hasOwn(cleaned as object, 'a')).toBe(true);
  });

  it('refuses a __proto__ key that collides with one that cleans to it', () => {
    let thrown: unknown;
    try {
      stripControlCharacters(
        JSON.parse(String.raw`{"__proto__":1,"__pro\u0007to__":2}`),
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });
  });
});
