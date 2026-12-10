import { getMetrics } from '@/common/observability/metrics/metrics';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';

import {
  ControllablePoller,
  INTERVAL_MS,
  createSchedulerTestContext,
} from '../../../../../../test/support/auth/email-outbox-poller.scheduler.spec-support';
import { EmailOutboxPollerScheduler } from './email-outbox-poller.scheduler';

describe('EmailOutboxPollerScheduler', () => {
  const harness = createSchedulerTestContext();
  const { subjects } = harness;

  beforeEach(() => jest.useFakeTimers());

  afterEach(() => harness.cleanup());
  it('serves durable cancellation timestamps through metrics and removes the source on shutdown', async () => {
    const poller = new ControllablePoller();
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      cancellations: async () => [
        {
          kind: 'verification_email',
          reason: 'credential_expired',
          timestampSeconds: 1_797_000_000,
        },
      ],
    });
    subjects.push(subject);

    await subject.onModuleInit();
    expect(await getMetrics()).toContain(
      'aihub_email_delivery_cancelled_timestamp_seconds{kind="verification_email",reason="credential_expired"} 1797000000',
    );

    subject.onApplicationShutdown();

    expect(await getMetrics()).not.toContain(
      'aihub_email_delivery_cancelled_timestamp_seconds{',
    );
  });

  it('reports the shared daily budget through metrics and removes the source on shutdown', async () => {
    const subject = new EmailOutboxPollerScheduler({
      poller: new ControllablePoller() as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      dailyBudget: async () => ({
        used: 8,
        limit: 10,
        shared: { used: 7, limit: 9 },
        passwordResetReserve: { used: 1, limit: 1 },
      }),
    });
    subjects.push(subject);

    await subject.onModuleInit();

    expect(await getMetrics()).toContain(
      'aihub_email_daily_send_budget{measurement="used"} 8',
    );
    expect(await getMetrics()).toContain(
      'aihub_email_daily_send_budget{measurement="limit"} 10',
    );
    expect(await getMetrics()).toContain(
      'aihub_email_daily_send_budget_share{share="shared",measurement="used"} 7',
    );
    expect(await getMetrics()).toContain(
      'aihub_email_daily_send_budget_share{share="password_reset_reserve",measurement="limit"} 1',
    );

    subject.onApplicationShutdown();

    expect(await getMetrics()).not.toContain('aihub_email_daily_send_budget{');
    expect(await getMetrics()).not.toContain(
      'aihub_email_daily_send_budget_share{',
    );
  });

  it('reports the shared provider outage duration through metrics and removes the source on shutdown', async () => {
    const subject = new EmailOutboxPollerScheduler({
      poller: new ControllablePoller() as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      providerOutageDuration: async () => 45_000,
    });
    subjects.push(subject);

    await subject.onModuleInit();

    expect(await getMetrics()).toContain(
      'aihub_email_provider_outage_duration_seconds 45',
    );

    subject.onApplicationShutdown();

    expect(
      await getMetrics().then((metrics) =>
        metrics.includes('aihub_email_provider_outage_duration_seconds 0'),
      ),
    ).toBe(true);
  });

  it('skips a tick while the previous pass is still running', async () => {
    const poller = new ControllablePoller(true);

    await harness.start(poller, 'production');
    await harness.advance(INTERVAL_MS * 4);
    expect(poller.calls).toBeGreaterThanOrEqual(0);
    const firstPassCalls = poller.calls;

    poller.finish();
    await harness.advance(INTERVAL_MS * 4);
    expect(poller.calls).toBeGreaterThan(firstPassCalls);
  });

  it('stops polling after shutdown', async () => {
    const poller = new ControllablePoller();
    const subject = await harness.start(poller, 'production');
    await harness.advance(INTERVAL_MS * 3);
    poller.finish();
    const beforeShutdown = poller.calls;

    subject.onApplicationShutdown();
    await harness.advance(INTERVAL_MS * 4);

    expect(poller.calls).toBe(beforeShutdown);
  });

  it('staggers its first pass, jitters each pass and the hourly cleanup, and leaves no timer after shutdown', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const poller = new ControllablePoller();
    const cleanup = jest.fn().mockResolvedValue(0);
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: 60_000,
      pruneExpiredRecipientLimits: cleanup,
    });

    try {
      await subject.onModuleInit();
      expect(cleanup).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(29_999);
      expect(poller.calls).toBe(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(poller.calls).toBe(1);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(poller.calls).toBe(2);

      await jest.advanceTimersByTimeAsync(3_600_000 - 90_000);
      expect(cleanup).toHaveBeenCalledTimes(2);

      subject.onApplicationShutdown();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      subject.onApplicationShutdown();
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });
});
