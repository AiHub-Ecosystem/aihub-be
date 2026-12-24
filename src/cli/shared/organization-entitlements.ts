import { publishedEntitlements } from '@/catalog/operations/operation-catalog';
import { SANDBOX_STANDING_ENTITLEMENT } from '@/modules/gateway/public/sandbox-dispatch-budget';

/** What an operator may put on an Organization: the published set and the Sandbox standing grant. */
export function supportedOrganizationEntitlements(): readonly string[] {
  return [...publishedEntitlements(), SANDBOX_STANDING_ENTITLEMENT];
}
