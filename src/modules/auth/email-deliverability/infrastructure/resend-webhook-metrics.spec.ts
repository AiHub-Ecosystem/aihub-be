import { getMetrics, registry } from '@/common/observability/metrics/metrics';
import { recordResendWebhookClassification } from './resend-webhook-metrics';

describe('Resend webhook classification metrics', () => {
  beforeEach(() => registry.resetMetrics());

  it('exposes bounded classifications and counts new verified events', async () => {
    recordResendWebhookClassification('hard_bounce');
    recordResendWebhookClassification('unmatched');
    const metrics = await getMetrics();
    expect(metrics).toContain(
      'aihub_resend_webhook_classified_total{classification="hard_bounce"} 1',
    );
    expect(metrics).toContain(
      'aihub_resend_webhook_classified_total{classification="unmatched"} 1',
    );
    expect(metrics).not.toMatch(/email|svix|recipient|message_id/);
  });
});
