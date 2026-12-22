import {
  AUDIT_URL,
  OrganizationAuditEventHarness,
  auditBody,
  event,
  expectErrorCode,
} from '../../../../../test/support/identity/organization-audit-event.controller.spec-support';

describe('Organization audit trail HTTP flow', () => {
  const harness = new OrganizationAuditEventHarness();

  beforeEach(() => harness.reset());

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  describe('authorization', () => {
    async function refusalBody(): Promise<string> {
      const response = await harness.read();
      expect(response.statusCode).toBe(403);
      return response.body;
    }

    it('refuses a member', async () => {
      harness.admission.callerRole = 'member';

      await refusalBody();
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });

    it('refuses a disabled membership', async () => {
      harness.admission.callerStatus = 'disabled';

      await refusalBody();
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });

    it('refuses a caller with no membership in the named organization', async () => {
      harness.admission.callerMembershipExists = false;

      await refusalBody();
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });

    /**
     * The point of the single message constant: a caller must not be able to
     * tell a suspended organization from one they simply do not belong to.
     */
    it('answers every refusal identically', async () => {
      harness.admission.callerRole = 'member';
      const memberRefusal = await refusalBody();

      harness.admission.callerRole = 'owner';
      harness.admission.callerStatus = 'disabled';
      const disabledRefusal = await refusalBody();

      harness.admission.callerStatus = 'active';
      harness.admission.callerMembershipExists = false;
      const strangerRefusal = await refusalBody();

      expect(disabledRefusal).toBe(memberRefusal);
      expect(strangerRefusal).toBe(memberRefusal);
    });

    it('reads the trail of a suspended organization', async () => {
      harness.admission.organizationStatus = 'suspended';
      harness.auditEvents.listAuditEvents.mockResolvedValue([event()]);

      const response = await harness.read();

      expect(response.statusCode).toBe(200);
      expect(auditBody(response).data.events).toHaveLength(1);
    });
  });

  describe('filtering', () => {
    it('filters by one action', async () => {
      await harness.read(`${AUDIT_URL}?action=api_key.revoked`);

      expect(harness.readCall().filter.actions).toEqual(['api_key.revoked']);
    });

    it('filters by several actions', async () => {
      await harness.read(
        `${AUDIT_URL}?action=api_key.revoked&action=api_key.rotated`,
      );

      expect(harness.readCall().filter.actions).toEqual([
        'api_key.revoked',
        'api_key.rotated',
      ]);
    });

    it('sends one canonical action once when a request repeats it', async () => {
      await harness.read(
        `${AUDIT_URL}?action=api_key.revoked&action=api_key.revoked`,
      );

      expect(harness.readCall().filter.actions).toEqual(['api_key.revoked']);
    });

    it('filters by outcome', async () => {
      await harness.read(`${AUDIT_URL}?outcome=denied`);

      expect(harness.readCall().filter.outcome).toBe('denied');
    });

    it('filters by each window bound independently', async () => {
      await harness.read(`${AUDIT_URL}?from=2026-09-01T00:00:00Z`);
      expect(harness.readCall().filter).toEqual({
        from: new Date('2026-09-01T00:00:00.000Z'),
      });

      jest.clearAllMocks();
      await harness.read(`${AUDIT_URL}?to=2026-09-30T00:00:00Z`);
      expect(harness.readCall().filter).toEqual({
        to: new Date('2026-09-30T00:00:00.000Z'),
      });
    });

    it('filters by a half-open window', async () => {
      await harness.read(
        `${AUDIT_URL}?from=2026-09-01T00:00:00Z&to=2026-09-30T00:00:00Z`,
      );

      expect(harness.readCall().filter).toEqual({
        from: new Date('2026-09-01T00:00:00.000Z'),
        to: new Date('2026-09-30T00:00:00.000Z'),
      });
    });

    it('refuses a misspelled filter name rather than returning an unfiltered page', async () => {
      const response = await harness.read(`${AUDIT_URL}?actoin=member.removed`);

      expect(response.statusCode).toBe(400);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Request failed validation',
          retryable: false,
        },
      });
      expect(response.body).not.toContain('actoin');
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });

    it('refuses an undeclared parameter', async () => {
      const response = await harness.read(`${AUDIT_URL}?unexpected=value`);

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });

    it('refuses an action it does not name rather than returning an empty page', async () => {
      const response = await harness.read(
        `${AUDIT_URL}?action=api_key.exploded`,
      );

      expect(response.statusCode).toBe(400);
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });

    it('refuses an outcome it does not name', async () => {
      expect(
        (await harness.read(`${AUDIT_URL}?outcome=maybe`)).statusCode,
      ).toBe(400);
    });

    it('refuses an inverted window', async () => {
      const response = await harness.read(
        `${AUDIT_URL}?from=2026-09-30T00:00:00Z&to=2026-09-01T00:00:00Z`,
      );

      expect(response.statusCode).toBe(400);
    });

    it('refuses an equal window, because it is half-open and empty', async () => {
      const response = await harness.read(
        `${AUDIT_URL}?from=2026-09-01T00:00:00Z&to=2026-09-01T00:00:00Z`,
      );

      expect(response.statusCode).toBe(400);
    });

    it('refuses a bound that is not UTC', async () => {
      expect(
        (await harness.read(`${AUDIT_URL}?from=2026-09-01T00:00:00%2B07:00`))
          .statusCode,
      ).toBe(400);
    });

    it('refuses a date that does not exist', async () => {
      expect(
        (await harness.read(`${AUDIT_URL}?from=2026-02-30T00:00:00Z`))
          .statusCode,
      ).toBe(400);
    });
  });
});
