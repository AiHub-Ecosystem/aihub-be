import { soleOwnedOrganizations } from './account-closure-memberships';

describe('soleOwnedOrganizations', () => {
  it('names each Organization the closing account alone owns, and no other', () => {
    expect(
      soleOwnedOrganizations([
        {
          organizationId: 'org_alone',
          organizationName: 'Alone Ltd',
          role: 'owner',
          otherActiveOwners: 0,
        },
        {
          organizationId: 'org_shared',
          organizationName: 'Shared Ltd',
          role: 'owner',
          otherActiveOwners: 1,
        },
        {
          organizationId: 'org_member',
          organizationName: 'Member Ltd',
          role: 'member',
          otherActiveOwners: 0,
        },
        {
          organizationId: 'org_admin',
          organizationName: 'Admin Ltd',
          role: 'admin',
          otherActiveOwners: 0,
        },
      ]),
    ).toEqual([{ id: 'org_alone', name: 'Alone Ltd' }]);
  });

  it('blocks nothing for an account without memberships', () => {
    expect(soleOwnedOrganizations([])).toEqual([]);
  });
});
