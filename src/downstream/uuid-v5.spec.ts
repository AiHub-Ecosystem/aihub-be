import { uuidV5 } from './uuid-v5';

const RFC_DNS_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

describe('uuidV5', () => {
  it('matches the RFC 4122 name-based vector for python.org in the DNS namespace', () => {
    expect(uuidV5('python.org', RFC_DNS_NAMESPACE)).toBe(
      '886313e1-3b8a-5372-9b90-0c9aee199e5d',
    );
  });
});
