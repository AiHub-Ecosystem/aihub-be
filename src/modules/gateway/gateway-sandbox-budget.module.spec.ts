import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';

import { selectSandboxOrganizationPolicyReader } from '@/modules/gateway/gateway-sandbox-budget.module';
import { organizationPolicyReaderHolder } from '../../../test/support/gateway/sandbox-budget.spec-support';

type PolicyReader = PrismaClientHolder['prisma'];

describe('Sandbox organization policy reader selection', () => {
  const writer = { id: 'writer' } as unknown as PolicyReader;
  const read = { id: 'read' } as unknown as PolicyReader;

  it('reads Organization policy from the writer in Production', () => {
    expect(
      selectSandboxOrganizationPolicyReader(
        'production',
        organizationPolicyReaderHolder(writer),
        organizationPolicyReaderHolder(read),
      ),
    ).toBe(writer);
  });

  it('reads Organization policy from the restricted control-plane login in Sandbox', () => {
    expect(
      selectSandboxOrganizationPolicyReader(
        'sandbox',
        organizationPolicyReaderHolder(writer),
        organizationPolicyReaderHolder(read),
      ),
    ).toBe(read);
  });
});
