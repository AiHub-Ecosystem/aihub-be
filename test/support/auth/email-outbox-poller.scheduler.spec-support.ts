import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';

import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';

/** Short enough to keep the suite fast, long enough to order deterministically. */
export const INTERVAL_MS = 5;

export class ControllablePoller {
  calls = 0;
  dispatchCalls = 0;
  private release: (() => void) | undefined;

  constructor(private readonly holdOpen = false) {}

  async runOnce(): Promise<{
    claimed: number;
    providerAccepted: number;
    cancelled: number;
    failed: number;
    deferred: number;
    claimedIds: readonly string[];
  }> {
    this.dispatchCalls += 1;
    await this.reconcile();
    return {
      claimed: 1,
      providerAccepted: 1,
      cancelled: 0,
      failed: 0,
      deferred: 0,
      claimedIds: [],
    };
  }

  async reconcile(): Promise<{ cancelled: number; failed: number }> {
    this.calls += 1;
    if (this.holdOpen) {
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
    }
    return { cancelled: 0, failed: 0 };
  }

  finish(): void {
    this.release?.();
  }
}

export function scheduler(
  poller: ControllablePoller,
  intervalMs = INTERVAL_MS,
  enabled = true,
): EmailOutboxPollerScheduler {
  return new EmailOutboxPollerScheduler({
    poller: poller as unknown as EmailDeliveryPoller,
    intervalMs,
    enabled,
  });
}
export interface SchedulerTestContext {
  readonly subjects: EmailOutboxPollerScheduler[];
  advance(ms: number): Promise<void>;
  start(
    poller: ControllablePoller,
    nodeEnv: string,
  ): Promise<EmailOutboxPollerScheduler>;
  cleanup(): void;
}

export function createSchedulerTestContext(): SchedulerTestContext {
  const subjects: EmailOutboxPollerScheduler[] = [];
  return {
    subjects,
    advance: async (ms: number): Promise<void> => {
      await jest.advanceTimersByTimeAsync(ms);
    },
    start: async (
      poller: ControllablePoller,
      nodeEnv: string,
    ): Promise<EmailOutboxPollerScheduler> => {
      const subject = scheduler(poller, INTERVAL_MS, nodeEnv !== 'test');
      subjects.push(subject);
      await subject.onModuleInit();
      return subject;
    },
    cleanup: (): void => {
      for (const subject of subjects.splice(0)) {
        subject.onApplicationShutdown();
      }
      jest.useRealTimers();
    },
  };
}
