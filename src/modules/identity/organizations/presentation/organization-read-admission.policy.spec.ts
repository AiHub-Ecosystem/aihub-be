import {
  ORGANIZATION_READ_ADMISSION,
  type OrganizationReadSurface,
} from '@/modules/identity/membership/application/organization-admission';

import {
  CALLER_KINDS,
  EXPECTED,
  OrganizationReadAdmissionHarness,
  PUBLISHED_REFUSALS,
  arrangeCaller,
} from '../../../../../test/support/identity/organization-read-admission.spec-support';

describe('Organization read admission through the public route', () => {
  const harness = new OrganizationReadAdmissionHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('agrees with the shared policy table on every surface and caller', () => {
    for (const surface of Object.keys(EXPECTED) as OrganizationReadSurface[]) {
      const rule = ORGANIZATION_READ_ADMISSION[surface];

      for (const kind of CALLER_KINDS) {
        const arrangement = arrangeCaller(kind);
        const admitsRole = rule.admittedRoles.includes(arrangement.role);
        const suspensionAllows =
          !rule.suspensionClosesSurface ||
          arrangement.organizationStatus === 'active';
        // A disabled or absent membership never reaches either check.
        const expectedOutcome =
          arrangement.exists &&
          arrangement.status === 'active' &&
          admitsRole &&
          suspensionAllows
            ? 'read'
            : 'refused';

        expect({
          surface,
          kind,
          outcome: EXPECTED[surface][kind],
        }).toEqual({ surface, kind, outcome: expectedOutcome });
      }
    }
  });

  // The published wording is pinned here rather than read from the table, so
  // editing a refusal string in the table fails the build instead of quietly
  // changing what every caller is told.
  it('publishes exactly the refusal text each surface has always returned', () => {
    for (const surface of Object.keys(
      PUBLISHED_REFUSALS,
    ) as OrganizationReadSurface[]) {
      expect({
        surface,
        refusal: ORGANIZATION_READ_ADMISSION[surface].refusal,
      }).toEqual({
        surface,
        refusal: PUBLISHED_REFUSALS[surface],
      });
    }
  });
});
