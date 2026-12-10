import {
  ORGANIZATION_ID,
  OrganizationAuditEventHarness,
  REQUEST_ID,
  USER_ID,
  auditBody,
  event,
} from '../../../../../test/support/identity/organization-audit-event.controller.spec-support';

describe('Organization audit trail HTTP flow', () => {
  const harness = new OrganizationAuditEventHarness();

  beforeEach(() => harness.reset());

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  describe('reading the trail', () => {
    it('returns the recorded acts for an owner', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue([event()]);

      const response = await harness.read();

      expect(response.statusCode).toBe(200);
      expect(response.json<unknown>()).toEqual({
        data: {
          events: [
            {
              event_id: 'oae_01J00000000000000000000001',
              action: 'api_key.revoked',
              outcome: 'applied',
              actor_source: 'self_declared_operator',
              target_type: 'api_key',
              target_label: 'Prod backend',
              detail: { keyPrefix: 'aihub_sk_A1b2C3' },
              actor_username: 'ada',
              originating_request_id: 'req_01J0000000000000000000000X',
              occurred_at: '2026-09-21T08:00:00.000Z',
            },
          ],
          next_cursor: null,
        },
        meta: { request_id: REQUEST_ID },
      });
    });

    it('matches the published contract', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue([event()]);

      const response = await harness.read();

      expect(auditBody(response).data.events).toHaveLength(1);
    });

    it('reads the trail for an admin', async () => {
      harness.admission.callerRole = 'admin';

      const response = await harness.read();

      expect(response.statusCode).toBe(200);
    });

    it('scopes the read to the organization named in the path', async () => {
      await harness.read();

      expect(harness.readCall().organizationId).toBe(ORGANIZATION_ID);
    });

    /**
     * What this seam can prove is that the boundary adds no identifier of its
     * own and leaks none from the caller's session. That a *stored* target
     * identifier — a User Account ID for a membership event — never escapes is
     * proven where a real row exists, in the read repository's own spec.
     */
    it('adds no user account id at the boundary', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue([
        event({
          action: 'membership.disabled',
          targetType: 'membership',
          targetLabel: 'grace',
          detail: {
            role: 'member',
            fromStatus: 'active',
            toStatus: 'disabled',
          },
        }),
      ]);

      const body = (await harness.read()).body;

      expect(body).not.toContain(USER_ID);
      expect(body).not.toContain('target_id');
      expect(body).not.toContain('usr_');
    });

    /**
     * The order itself is the repository's, proven against a real engine in
     * the database lane. What matters here is that the boundary hands it
     * through untouched rather than re-sorting it into something else.
     */
    it('preserves the order the repository returned', async () => {
      const older = event({
        id: 'oae_01J00000000000000000000001',
        occurredAt: new Date('2026-09-20T08:00:00.000Z'),
      });
      const newer = event({
        id: 'oae_01J00000000000000000000002',
        occurredAt: new Date('2026-09-21T08:00:00.000Z'),
      });
      harness.auditEvents.listAuditEvents.mockResolvedValue([newer, older]);

      const response = await harness.read();

      expect(
        auditBody(response).data.events.map((entry) => entry.event_id),
      ).toEqual([newer.id, older.id]);
    });

    it('returns a redacted event with an absent label rather than hiding it', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue([
        event({
          action: 'invitation.sent',
          targetType: 'invitation',
          targetLabel: null,
        }),
      ]);

      const response = await harness.read();

      expect(response.statusCode).toBe(200);
      expect(auditBody(response).data.events).toHaveLength(1);
      expect(auditBody(response).data.events[0]?.target_label).toBeNull();
    });
  });
});
