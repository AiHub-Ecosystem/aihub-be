import { builtMainGate } from './built-app-boot';

describe('builtMainGate (#2341)', () => {
  it('runs when the built application exists', () => {
    expect(builtMainGate(true, 'true')).toBe('run');
    expect(builtMainGate(true, undefined)).toBe('run');
  });

  it('fails in CI when the built application is missing', () => {
    expect(builtMainGate(false, 'true')).toBe('fail');
  });

  it('skips only outside CI when the built application is missing', () => {
    expect(builtMainGate(false, undefined)).toBe('skip');
    expect(builtMainGate(false, 'false')).toBe('skip');
  });
});
