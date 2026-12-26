import { decodeAuditCursor, encodeAuditCursor } from './audit-cursor';

describe('decodeAuditCursor', () => {
  const ORG = 'org_acme';
  const position = {
    occurredAt: new Date('2026-01-01T00:00:00.000Z'),
    id: 'oae_01J00000000000000000000000',
  };

  function forged(id: string, organizationId = ORG): string {
    // A cursor whose position id does not validate: minted, then tampered.
    return encodeAuditCursor(
      { occurredAt: position.occurredAt, id },
      {},
      organizationId,
    );
  }

  it('reads back the position it encoded', () => {
    expect(
      decodeAuditCursor(encodeAuditCursor(position, {}, ORG), {}, ORG),
    ).toEqual(position);
  });

  it('encodes through the shared Identity cursor envelope', () => {
    const payload = JSON.parse(
      Buffer.from(encodeAuditCursor(position, {}, ORG), 'base64url').toString(
        'utf8',
      ),
    ) as unknown;

    expect(payload).toMatchObject({
      v: 1,
      pos: {
        occurredAt: position.occurredAt.toISOString(),
        id: position.id,
      },
    });
    expect(payload).toHaveProperty(
      's',
      expect.stringMatching(/^[0-9a-f]{16}$/),
    );
  });

  it('refuses a cursor minted for a different Organization', () => {
    // The scope check: a cursor issued under org_acme must not be accepted by
    // org_other's path even with identical filters.
    const cursor = encodeAuditCursor(position, {}, 'org_acme');

    expect(decodeAuditCursor(cursor, {}, 'org_other')).toBeUndefined();
  });

  it('refuses a cursor minted against a different filter', () => {
    const cursor = encodeAuditCursor(position, { outcome: 'applied' }, ORG);

    expect(decodeAuditCursor(cursor, {}, ORG)).toBeUndefined();
  });

  it.each(['', 'oae_01J0000000000000000000000\u0000', "x' OR 1=1", 'oae_'])(
    'refuses a cursor whose id %j is not an event id',
    (id) => {
      expect(decodeAuditCursor(forged(id), {}, ORG)).toBeUndefined();
    },
  );
});
