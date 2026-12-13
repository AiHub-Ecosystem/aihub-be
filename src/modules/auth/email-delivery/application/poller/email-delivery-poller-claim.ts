import type { ClaimEmailDeliveryRequestsInput } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type { EmailDispatchClaimPort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';

export async function claimEmailDeliveryBatch(
  store: EmailDispatchClaimPort,
  input: ClaimEmailDeliveryRequestsInput & { readonly batchSize: number },
  claimSuppressed: boolean,
): ReturnType<EmailDispatchClaimPort['claim']> {
  if (claimSuppressed) return Promise.resolve([]);
  const { batchSize, ...claim } = input;
  return store.claim({
    ...claim,
    limit: Math.min(input.ids?.length ?? batchSize, batchSize),
  });
}
