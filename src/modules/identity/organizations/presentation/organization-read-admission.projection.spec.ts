import { type OpenOrganizationInvitationRecord } from '@/modules/identity/invitations/application/organization-invitation.port';

import {
  OrganizationReadAdmissionHarness,
  REQUEST_ID,
  arrangeCaller,
} from '../../../../../test/support/identity/organization-read-admission.spec-support';

describe('Organization read admission through the public route', () => {
  const harness = new OrganizationReadAdmissionHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('projects an open invitation as actionable, keeping the pending status public', async () => {
    const createdAt = new Date('2026-09-21T11:00:00.000Z');
    const expiresAt = new Date('2026-09-22T11:00:00.000Z');
    const stored: OpenOrganizationInvitationRecord = {
      invitationId: 'oiv_01J00000000000000000000000',
      email: 'invitee@example.com',
      role: 'member',
      invitedByUsername: 'ada',
      createdAt,
      expiresAt,
    };
    harness.invitations.listOpenInvitations.mockResolvedValue([stored]);
    harness.caller = arrangeCaller('owner of an active Organization');

    const response = await harness.read('open_invitations');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: {
        invitations: [
          {
            invitation_id: 'oiv_01J00000000000000000000000',
            email: 'invitee@example.com',
            role: 'member',
            invited_by_username: 'ada',
            created_at: createdAt.toISOString(),
            expires_at: expiresAt.toISOString(),
            status: 'pending',
          },
        ],
        next_cursor: null,
      },
      meta: { request_id: REQUEST_ID },
    });
  });

  it('reads the store only when the caller is admitted', async () => {
    harness.caller = arrangeCaller('a caller outside the Organization');
    await harness.read('open_invitations');
    const refusedInvitations =
      harness.invitations.listOpenInvitations.mock.calls.length;

    await harness.read('audit_read');
    const refusedAudit = harness.auditEvents.listAuditEvents.mock.calls.length;

    await harness.read('identity_configuration');
    const refusedConfigs =
      harness.identityConfigs.findByOrganizationId.mock.calls.length;

    harness.caller = arrangeCaller('owner of an active Organization');
    await harness.read('open_invitations');
    await harness.read('audit_read');
    await harness.read('identity_configuration');

    expect([
      harness.invitations.listOpenInvitations.mock.calls.length -
        refusedInvitations,
      harness.auditEvents.listAuditEvents.mock.calls.length - refusedAudit,
      harness.identityConfigs.findByOrganizationId.mock.calls.length -
        refusedConfigs,
    ]).toEqual([1, 1, 1]);
  });

  // The table above is written by hand on purpose. This is what keeps it
  // honest: if the policy table and the hand-written matrix ever disagree, one
  // of the two suites fails instead of the pair drifting apart unnoticed.
});
