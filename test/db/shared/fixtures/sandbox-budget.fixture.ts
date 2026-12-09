import { PostgresSandboxDispatchBudget } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';

/** The allowance/rollover fixtures keep their explicit standing policy in the same test database. */
export function sandboxBudgetFixture(
  client: ConstructorParameters<typeof PostgresSandboxDispatchBudget>[0],
  now: () => Date,
  trial?: ConstructorParameters<typeof PostgresSandboxDispatchBudget>[2],
): PostgresSandboxDispatchBudget {
  return new PostgresSandboxDispatchBudget(client, now, trial, {
    organizationPolicyReader: client,
  });
}
