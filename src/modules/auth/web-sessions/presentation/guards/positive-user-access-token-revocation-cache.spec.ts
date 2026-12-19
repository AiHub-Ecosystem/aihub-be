import { PositiveUserAccessTokenRevocationCache } from './positive-user-access-token-revocation-cache';

const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const VALID_UNTIL = new Date(NOW + 10_000);

describe('PositiveUserAccessTokenRevocationCache', () => {
  it('stops recognizing a revoked token at its validity deadline', () => {
    const cache = new PositiveUserAccessTokenRevocationCache();
    cache.remember({
      issuer: 'https://issuer.example',
      jti: 'jti-1',
      validUntil: VALID_UNTIL,
      now: new Date(NOW),
    });

    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-1',
        now: new Date(NOW + 9_999),
      }),
    ).toBe(true);
    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-1',
        now: VALID_UNTIL,
      }),
    ).toBe(false);
  });

  it('does not store a verdict that is already outside the token validity window', () => {
    const cache = new PositiveUserAccessTokenRevocationCache();
    cache.remember({
      issuer: 'https://issuer.example',
      jti: 'expired-jti',
      validUntil: new Date(NOW),
      now: new Date(NOW),
    });

    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'expired-jti',
        now: new Date(NOW),
      }),
    ).toBe(false);
  });

  it('removes an expired entry when observed before evicting a live older entry', () => {
    const cache = new PositiveUserAccessTokenRevocationCache();
    for (let index = 0; index < 10_000; index += 1) {
      cache.remember({
        issuer: 'https://issuer.example',
        jti: `jti-${index}`,
        validUntil: new Date(NOW + (index === 1 ? 1 : 60_000)),
        now: new Date(NOW),
      });
    }

    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-1',
        now: new Date(NOW + 2),
      }),
    ).toBe(false);
    cache.remember({
      issuer: 'https://issuer.example',
      jti: 'jti-newest',
      validUntil: new Date(NOW + 60_000),
      now: new Date(NOW + 2),
    });

    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-0',
        now: new Date(NOW + 2),
      }),
    ).toBe(true);
    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-newest',
        now: new Date(NOW + 2),
      }),
    ).toBe(true);
  });

  it('evicts the oldest positive verdict when the fixed capacity is reached', () => {
    const cache = new PositiveUserAccessTokenRevocationCache();
    const validUntil = new Date(NOW + 60_000);
    for (let index = 0; index < 10_000; index += 1) {
      cache.remember({
        issuer: 'https://issuer.example',
        jti: `jti-${index}`,
        validUntil,
        now: new Date(NOW),
      });
    }
    cache.remember({
      issuer: 'https://issuer.example',
      jti: 'jti-newest',
      validUntil,
      now: new Date(NOW),
    });

    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-0',
        now: new Date(NOW),
      }),
    ).toBe(false);
    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-1',
        now: new Date(NOW),
      }),
    ).toBe(true);
    expect(
      cache.has({
        issuer: 'https://issuer.example',
        jti: 'jti-newest',
        now: new Date(NOW),
      }),
    ).toBe(true);
  });
});
