import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';

import { selectSandboxOrganizationPolicyReader } from '@/modules/gateway/gateway-sandbox-budget.module';

type PolicyReader = PrismaClientHolder['prisma'];

function holder(prisma: PolicyReader): PrismaClientHolder {
  return { prisma } as unknown as PrismaClientHolder;
}

describe('Sandbox organization policy reader selection', () => {
  const writer = { id: 'writer' } as unknown as PolicyReader;
  const read = { id: 'read' } as unknown as PolicyReader;

  it('reads Organization policy from the writer in Production', () => {
    expect(
      selectSandboxOrganizationPolicyReader(
        'production',
        holder(writer),
        holder(read),
      ),
    ).toBe(writer);
  });

  it('reads Organization policy from the restricted control-plane login in Sandbox', () => {
    expect(
      selectSandboxOrganizationPolicyReader(
        'sandbox',
        holder(writer),
        holder(read),
      ),
    ).toBe(read);
  });
});
