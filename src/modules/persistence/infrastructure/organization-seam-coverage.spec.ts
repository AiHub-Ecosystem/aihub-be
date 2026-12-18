import {
  auditStamp,
  recordOrganizationAuditDenial,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import { PostgresSpeakingV2ResultOwnershipRepository } from '@/modules/speaking/grading/infrastructure/postgres-speaking-v2-result-ownership.repository';

import {
  NOW,
  ORG,
  context,
  groups,
  methodNames,
  seamViolations,
} from '../../../../test/support/persistence/organization-seam-coverage.spec-support';

describe('Organization seam coverage (#785, ADR-0109)', () => {
  it('Speaking ownership erasure runs inside the Organization seam', async () => {
    const prisma = new ScriptedPrisma();
    const repository = new PostgresSpeakingV2ResultOwnershipRepository(
      prisma.client(),
    );

    await repository.eraseByEndUser(
      {
        organizationId: ORG,
        endUserId: 'Learner-A',
      },
      500,
    );

    expect(seamViolations(prisma)).toEqual([]);
  });

  it.each(groups.map((group) => [group.name, group] as const))(
    '%s classifies every method',
    (_name, group) => {
      const classified = new Set([
        ...Object.keys(group.scoped),
        ...Object.keys(group.unscoped),
      ]);
      const unclassified = methodNames(group.prototype).filter(
        (name) => !classified.has(name),
      );
      expect(unclassified).toEqual([]);
    },
  );

  const cases = groups.flatMap((group) =>
    Object.entries(group.scoped).map(
      ([method, run]) => [`${group.name}.${method}`, run] as const,
    ),
  );

  it.each(cases)('%s runs inside the Organization seam', async (_name, run) => {
    const prisma = new ScriptedPrisma();
    await Promise.resolve(run(prisma.client())).catch(() => undefined);
    expect(seamViolations(prisma)).toEqual([]);
  });

  it('recordOrganizationAuditDenial runs inside the Organization seam', async () => {
    const prisma = new ScriptedPrisma();
    await recordOrganizationAuditDenial(
      prisma.client(),
      auditStamp({ context, organizationId: ORG }, 'usr_actor', NOW),
      {
        action: 'organization.renamed',
        organizationId: ORG,
        name: 'Acme Learning',
        denial: 'insufficient_authority',
      },
    );
    expect(seamViolations(prisma)).toEqual([]);
  });
});
