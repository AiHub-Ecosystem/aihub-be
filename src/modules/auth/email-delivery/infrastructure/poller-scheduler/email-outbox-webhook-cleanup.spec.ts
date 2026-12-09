import { Logger } from '@nestjs/common';

import { waitForBackgroundWork } from '@/common/http/runtime/background-work-tracker';
import type { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import {
  AUTH_EMAIL_RECIPIENT_LIMIT_CLEANUP_INTERVAL_MS,
  EmailOutboxPollerScheduler,
} from './email-outbox-poller.scheduler';

describe('Email Outbox webhook cleanup lifecycle', () => {
  let subject: EmailOutboxPollerScheduler;
  const poller = {
    reconcile: async () => ({ failed: 0, cancelled: 0 }),
  } as unknown as EmailDeliveryPoller;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    subject.onApplicationShutdown();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('starts webhook-only cleanup once and drains an in-flight pass through shutdown', async () => {
    let finish: (() => void) | undefined;
    const cleanup = jest.fn(
      () =>
        new Promise<number>((resolve) => {
          finish = () => resolve(0);
        }),
    );
    const closedCleanup = jest.fn().mockResolvedValue(0);
    subject = new EmailOutboxPollerScheduler({
      poller,
      pruneResendWebhookEvents: cleanup,
      pruneUndeliverableRecipients: closedCleanup,
    });
    await subject.onModuleInit();
    expect(cleanup).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(
      AUTH_EMAIL_RECIPIENT_LIMIT_CLEANUP_INTERVAL_MS * 2,
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
    let drained = false;
    const drain = waitForBackgroundWork(1000).then(() => {
      drained = true;
      return undefined;
    });
    subject.onApplicationShutdown();
    await Promise.resolve();
    expect(drained).toBe(false);
    finish?.();
    await drain;
    expect(closedCleanup).toHaveBeenCalledTimes(1);
    expect(drained).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(
      AUTH_EMAIL_RECIPIENT_LIMIT_CLEANUP_INTERVAL_MS * 2,
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('runs event cleanup after recipient cleanup fails and logs only its failure class', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const cleanup = jest.fn(async () => {
      throw new Error('private-provider-value');
    });
    subject = new EmailOutboxPollerScheduler({
      poller,
      pruneExpiredRecipientLimits: async () => {
        throw new Error('private-counter-value');
      },
      pruneResendWebhookEvents: cleanup,
      pruneUndeliverableRecipients: async () => 0,
    });
    await subject.onModuleInit();
    await Promise.resolve();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      event: 'resend_webhook_event_cleanup_failed',
      failure_class: 'unknown',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-');
  });
});
