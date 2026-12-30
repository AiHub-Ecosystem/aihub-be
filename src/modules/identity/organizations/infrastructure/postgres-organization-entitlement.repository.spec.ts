import type { PrismaClient } from '@/modules/persistence/persistence.module';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import { PostgresOrganizationEntitlementRepository } from './postgres-organization-entitlement.repository';

function scriptedClient(organizationEntitlements: readonly string[]) {
  const prisma = new ScriptedPrisma();
  prisma.inside = [
    [{ set_config: 'org_acme' }],
    [{ id: 'usr_ops' }],
    [{ name: 'Acme', entitlements: organizationEntitlements }],
    [{ keyHash: Buffer.from('abc123', 'hex') }],
  ];
  const client = Object.assign(prisma.client(), {
    close: async () => undefined,
  }) as PrismaClient & { close(): Promise<void> };
  return { client, prisma };
}

const INPUT = {
  organizationId: 'org_acme',
  actorUsername: 'ops',
  entitlement: 'speaking',
  requestId: 'req_01J00000000000000000000002',
  occurredAt: new Date('2026-09-23T10:00:00Z'),
};

describe('PostgresOrganizationEntitlementRepository', () => {
  it('appends once and audits in the same transaction, returning key hashes for cache purge', async () => {
    const { client, prisma } = scriptedClient(['writing']);
    const repository = new PostgresOrganizationEntitlementRepository(client);

    await expect(repository.grantEntitlement(INPUT)).resolves.toEqual({
      kind: 'granted',
      keyHashes: ['abc123'],
    });

    const update = prisma.statements.find(
      ({ name }) => name === 'organization.update',
    );
    expect(update?.args[0]).toMatchObject({
      where: { id: 'org_acme' },
      data: { entitlements: ['writing', 'speaking'] },
    });
    const audit = prisma.statements.find(({ name }) =>
      name.includes('organization_audit_events'),
    );
    expect(audit?.args[4]).toBe('organization.entitlement_granted');
    expect(audit?.args[9]).toBe(JSON.stringify({ entitlement: 'speaking' }));
  });

  it('does not append or audit an entitlement already present', async () => {
    const { client, prisma } = scriptedClient(['writing', 'speaking']);
    const repository = new PostgresOrganizationEntitlementRepository(client);

    await expect(repository.grantEntitlement(INPUT)).resolves.toEqual({
      kind: 'unchanged',
      keyHashes: ['abc123'],
    });

    expect(
      prisma.statements.some(({ name }) => name === 'organization.update'),
    ).toBe(false);
    expect(
      prisma.statements.some(({ name }) =>
        name.includes('organization_audit_events'),
      ),
    ).toBe(false);
  });
});
