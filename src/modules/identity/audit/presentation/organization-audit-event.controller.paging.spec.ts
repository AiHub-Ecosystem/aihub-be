import {
  AUDIT_URL,
  OTHER_AUDIT_URL,
  OrganizationAuditEventHarness,
  type OrganizationAuditEventRecord,
  auditBody,
  event,
  nextCursor,
} from '../../../../../test/support/identity/organization-audit-event.controller.spec-support';

describe('Organization audit trail HTTP flow', () => {
  const harness = new OrganizationAuditEventHarness();

  beforeEach(() => harness.reset());

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  describe('paging', () => {
    function page(count: number): OrganizationAuditEventRecord[] {
      return Array.from({ length: count }, (_unused, index) =>
        event({
          id: `oae_01J0000000000000000000${String(index).padStart(4, '0')}`,
          occurredAt: new Date(Date.UTC(2026, 8, 21, 8, 0, count - index)),
        }),
      );
    }

    it('defaults to fifty and asks for one beyond the page', async () => {
      await harness.read();

      expect(harness.readCall().limit).toBe(51);
    });

    it('honours an explicit page size', async () => {
      await harness.read(`${AUDIT_URL}?limit=10`);

      expect(harness.readCall().limit).toBe(11);
    });

    it('ends the trail with a null cursor', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(2));

      const response = await harness.read(`${AUDIT_URL}?limit=10`);

      expect(auditBody(response).data.events).toHaveLength(2);
      expect(auditBody(response).data.next_cursor).toBeNull();
    });

    it('offers a cursor when another page follows', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(3));

      const response = await harness.read(`${AUDIT_URL}?limit=2`);

      expect(auditBody(response).data.events).toHaveLength(2);
      expect(typeof auditBody(response).data.next_cursor).toBe('string');
    });

    it('resumes from the cursor it handed out', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(3));
      const cursor = nextCursor(await harness.read(`${AUDIT_URL}?limit=2`));

      jest.clearAllMocks();
      harness.auditEvents.listAuditEvents.mockResolvedValue([]);
      const response = await harness.read(
        `${AUDIT_URL}?limit=2&cursor=${encodeURIComponent(cursor)}`,
      );

      expect(response.statusCode).toBe(200);
      const after = harness.readCall().after;
      expect(after?.id).toBe('oae_01J00000000000000000000001');
    });

    it('returns the same page when a cursor is replayed', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(3));
      const cursor = nextCursor(await harness.read(`${AUDIT_URL}?limit=2`));

      const url = `${AUDIT_URL}?limit=2&cursor=${encodeURIComponent(cursor)}`;
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(2));

      const first = await harness.read(url);
      const second = await harness.read(url);

      expect(second.body).toBe(first.body);
    });

    /**
     * The filter hash exists for this: a cursor minted under one filter must
     * not silently page through a different result set.
     */
    it('refuses a cursor whose filter changed under it', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(3));
      const cursor = nextCursor(
        await harness.read(`${AUDIT_URL}?limit=2&action=api_key.revoked`),
      );

      const response = await harness.read(
        `${AUDIT_URL}?limit=2&action=api_key.rotated&cursor=${encodeURIComponent(cursor)}`,
      );

      expect(response.statusCode).toBe(400);
    });

    /**
     * The Organization binding: a cursor minted under one Organization is not
     * accepted by another's path, even with identical filters. The endpoint
     * re-authorizes from the path, so the failure is the 400 the siblings
     * return, not a silently wrong page.
     */
    it('refuses a cursor replayed under a different Organization', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(3));
      const cursor = nextCursor(await harness.read(`${AUDIT_URL}?limit=2`));

      const response = await harness.read(
        `${OTHER_AUDIT_URL}?limit=2&cursor=${encodeURIComponent(cursor)}`,
      );

      expect(response.statusCode).toBe(400);
    });

    it('accepts a cursor when the same filters arrive in a different order', async () => {
      harness.auditEvents.listAuditEvents.mockResolvedValue(page(3));
      const cursor = nextCursor(
        await harness.read(
          `${AUDIT_URL}?limit=2&action=api_key.revoked&action=api_key.rotated&outcome=applied`,
        ),
      );

      const response = await harness.read(
        `${AUDIT_URL}?limit=2&outcome=applied&action=api_key.rotated&action=api_key.revoked&cursor=${encodeURIComponent(cursor)}`,
      );

      expect(response.statusCode).toBe(200);
    });

    it('refuses a malformed cursor', async () => {
      expect(
        (await harness.read(`${AUDIT_URL}?cursor=not-a-cursor`)).statusCode,
      ).toBe(400);
    });

    it('refuses a cursor carrying an unrecognized version', async () => {
      const stale = Buffer.from(
        JSON.stringify({
          v: 99,
          occurredAt: '2026-09-21T08:00:00.000Z',
          id: 'oae_01J00000000000000000000001',
          f: 'deadbeefdeadbeef',
        }),
        'utf8',
      ).toString('base64url');

      expect(
        (await harness.read(`${AUDIT_URL}?cursor=${stale}`)).statusCode,
      ).toBe(400);
    });

    it('refuses a repeated single-valued page size', async () => {
      const response = await harness.read(`${AUDIT_URL}?limit=10&limit=20`);

      expect(response.statusCode).toBe(400);
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });

    it('refuses a page size outside the range rather than clamping it', async () => {
      expect((await harness.read(`${AUDIT_URL}?limit=0`)).statusCode).toBe(400);
      expect((await harness.read(`${AUDIT_URL}?limit=201`)).statusCode).toBe(
        400,
      );
      expect((await harness.read(`${AUDIT_URL}?limit=-1`)).statusCode).toBe(
        400,
      );
      expect((await harness.read(`${AUDIT_URL}?limit=ten`)).statusCode).toBe(
        400,
      );
      expect(harness.auditEvents.listAuditEvents.mock.calls).toHaveLength(0);
    });
  });
});
