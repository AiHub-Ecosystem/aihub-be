import {
  INVITATION_REVOCATION_FORBIDDEN_MESSAGE,
  mayRevokeOrganizationInvitation,
} from './organization-invitation.revocation-policy';

describe('mayRevokeOrganizationInvitation', () => {
  it('keeps the public refusal wording in one place', () => {
    expect(INVITATION_REVOCATION_FORBIDDEN_MESSAGE).toBe(
      'Organization invitation revocation is forbidden',
    );
  });

  it.each([
    ['owner', 'owner'],
    ['owner', 'admin'],
    ['owner', 'member'],
    ['admin', 'member'],
  ] as const)('lets an %s revoke an invitation for %s', (actor, invited) => {
    expect(
      mayRevokeOrganizationInvitation({
        actorRole: actor,
        invitedRole: invited,
      }),
    ).toBe(true);
  });

  it.each([
    ['admin', 'admin'],
    ['admin', 'owner'],
    ['member', 'member'],
    ['member', 'admin'],
    ['member', 'owner'],
  ] as const)(
    'refuses an %s revoking an invitation for %s',
    (actor, invited) => {
      expect(
        mayRevokeOrganizationInvitation({
          actorRole: actor,
          invitedRole: invited,
        }),
      ).toBe(false);
    },
  );
});
