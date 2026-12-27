import {
  type WritingEmbedEnvironment,
  isValidWritingEmbedOrigin,
} from './writing-embed-config';

describe('isValidWritingEmbedOrigin', () => {
  const host253 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  it.each([
    ['https://a.com', 'production', true],
    ['https://a.com:8443', 'production', true],
    ['https://127.0.0.1', 'production', true],
    ['https://255.255.255.255', 'production', true],
    ['https://256.1.1.1', 'production', false],
    ['https://01.2.3.4', 'production', false],
    [`https://${'a'.repeat(63)}.example`, 'production', true],
    [`https://${'a'.repeat(64)}.example`, 'production', false],
    [`https://${host253}`, 'production', true],
    [`https://${host253}a`, 'production', false],
    ['https://A.com', 'production', false],
    ['https://a.com.', 'production', false],
    ['https://a..com', 'production', false],
    ['https://-a.com', 'production', false],
    ['https://a-.com', 'production', false],
    ['https://*.example.com', 'production', false],
    ['https://a.com/path', 'production', false],
    ['https://a.com?x', 'production', false],
    ['https://a.com#x', 'production', false],
    ['https://a.com;script-src', 'production', false],
    ['https://a.com,b.com', 'production', false],
    ["https://a.com'x", 'production', false],
    ['https://[::1]', 'production', false],
    ['http://localhost:3000', 'sandbox', true],
    ['http://localhost:80', 'sandbox', false],
    ['http://localhost:65536', 'sandbox', false],
    ['http://localhost', 'sandbox', false],
    ['http://localhost:3000', 'production', false],
  ] satisfies readonly (readonly [string, WritingEmbedEnvironment, boolean])[])(
    '%s in %s is valid: %s',
    (origin, environment, valid) => {
      expect(isValidWritingEmbedOrigin(origin, environment)).toBe(valid);
    },
  );
});
