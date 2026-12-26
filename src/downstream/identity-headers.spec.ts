import type { UserIdentityMode } from '@/common/request-context/request-context';
import {
  captureIdentityError,
  createIdentityContext,
} from '../../test/support/downstream/identity-context.spec-support';
import {
  requiredDownstreamIdentityHeaders,
  requiredEndUserId,
} from './identity-headers';

describe('requiredEndUserId', () => {
  it('returns the End-User ID exactly as resolved', () => {
    expect(
      requiredEndUserId(createIdentityContext('Student@Example.COM')),
    ).toBe('Student@Example.COM');
  });

  // ADR-0053: visible ASCII only, at most 256 characters, so neither a
  // control character nor an over-long value reaches a header or form field.
  it.each([
    ['a missing', undefined, 'USER_IDENTITY_REQUIRED'],
    ['a blank', '  ', 'USER_IDENTITY_REQUIRED'],
    ['a control-character', 'student\u0001id', 'INVALID_USER_IDENTITY'],
    ['a newline', 'student\nid', 'INVALID_USER_IDENTITY'],
    ['a spaced', 'student id', 'INVALID_USER_IDENTITY'],
    ['an over-length', 's'.repeat(257), 'INVALID_USER_IDENTITY'],
  ])(
    'refuses %s End-User ID before a downstream request exists',
    (_name, userId, code) => {
      expect(
        captureIdentityError(() =>
          requiredEndUserId(createIdentityContext(userId)),
        ),
      ).toMatchObject({ code });
    },
  );
});

describe('requiredDownstreamIdentityHeaders', () => {
  it('changes only the Organization header when the same End-User belongs to another Organization', () => {
    const first = requiredDownstreamIdentityHeaders(
      createIdentityContext('same-user', 'org_first'),
    );
    const second = requiredDownstreamIdentityHeaders(
      createIdentityContext('same-user', 'org_second'),
    );

    expect(second).toEqual({
      ...first,
      'x-aihub-organization-id': 'org_second',
    });
  });

  it.each(['declared_id', 'signed_assertion'] satisfies UserIdentityMode[])(
    'forwards the resolved %s identity mode',
    (identityMode) => {
      expect(
        requiredDownstreamIdentityHeaders(
          createIdentityContext('same-user', 'org_first', identityMode),
        )['x-aihub-user-identity-mode'],
      ).toBe(identityMode);
    },
  );

  it.each([null, '  ', 'acme', 'org_!acme', 'org_acme corp'])(
    'fails closed for Organization ID %s',
    (organizationId) => {
      expect(
        captureIdentityError(() =>
          requiredDownstreamIdentityHeaders(
            createIdentityContext('same-user', organizationId),
          ),
        ),
      ).toMatchObject({ code: 'INTERNAL_ERROR' });
    },
  );

  it.each([undefined, '  '])('fails closed for End-User ID %s', (userId) => {
    expect(
      captureIdentityError(() =>
        requiredDownstreamIdentityHeaders(
          createIdentityContext(userId, 'org_first'),
        ),
      ),
    ).toMatchObject({ code: 'USER_IDENTITY_REQUIRED' });
  });

  it('fails closed for a missing identity mode', () => {
    expect(
      captureIdentityError(() =>
        requiredDownstreamIdentityHeaders(
          createIdentityContext('same-user', 'org_first', null),
        ),
      ),
    ).toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
