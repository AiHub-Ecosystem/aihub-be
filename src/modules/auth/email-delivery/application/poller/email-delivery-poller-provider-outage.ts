import type { EmailDeliveryRequestRecord } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type { EmailProviderResponse } from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { emailProviderRetryAfterMs } from '@/modules/auth/email-delivery/application/send-policy/email-provider-retry-after.policy';
import type { EmailDeliveryPollerMaintenance } from './email-delivery-poller-maintenance';
import { EmailProviderPause } from './email-provider-pause';

export async function deferForProviderOutageResponse(input: {
  readonly request: EmailDeliveryRequestRecord;
  readonly response: EmailProviderResponse;
  readonly responseReceivedAt: Date;
  readonly probeToken: string | undefined;
  readonly reservationGeneration: number;
  readonly maintenance: EmailDeliveryPollerMaintenance;
  readonly pause: EmailProviderPause;
}): Promise<'provider_outage'> {
  const rateLimited = input.response.status === 429;
  const retryAfterMs = rateLimited
    ? emailProviderRetryAfterMs(
        input.response.retryAfter,
        input.responseReceivedAt,
      )
    : 0;
  const retryAt = await input.pause.open(
    retryAfterMs,
    input.responseReceivedAt,
    input.probeToken,
  );
  await input.maintenance.releaseUnspentAttempt(
    input.request,
    retryAt,
    input.reservationGeneration,
    rateLimited ? 'provider_rate_limited' : 'provider_server_error',
  );
  return 'provider_outage';
}
