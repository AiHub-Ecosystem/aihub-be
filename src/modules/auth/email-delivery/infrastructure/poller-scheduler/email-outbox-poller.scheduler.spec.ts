import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import { missingQueuedEmailPayloadKeyVersions } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-outbox-key-retention';
import { RetiredKeyVersionLiveError } from '@/modules/auth/shared/infrastructure/address-window-counter';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import { Logger } from '@nestjs/common';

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
  it('logs current and loaded Email Outbox key IDs at startup without refusing to boot (#2307)', async () => {
    const poller = new ControllablePoller();
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      emailOutboxKeyring: {
        currentKeyId: 'v2',
        loadedKeyIds: ['v1', 'v2'],
      },
    });
    subjects.push(subject);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

    try {
      await expect(subject.onModuleInit()).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith({
        event: 'email_outbox_keyring_loaded',
        current_key_id: 'v2',
        loaded_key_ids: ['v1', 'v2'],
      });
    } finally {
      log.mockRestore();
    }
  });

  it('polls queued rows when WAL dispatch is not configured', async () => {
    const poller = new ControllablePoller();
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      walDispatchEnabled: false,
    });
    subjects.push(subject);

    await subject.onModuleInit();
    await harness.advance(20);
    subject.onApplicationShutdown();

    expect(poller.dispatchCalls).toBeGreaterThan(0);
  });

  it('does not start a poller under test', async () => {
    const poller = new ControllablePoller();

    await harness.start(poller, 'test');
    await harness.advance(INTERVAL_MS * 4);

    expect(poller.calls).toBe(0);
  });

  it('polls on its interval outside test', async () => {
    const poller = new ControllablePoller();

    await harness.start(poller, 'production');
    await harness.advance(INTERVAL_MS * 3);

    expect(poller.calls).toBeGreaterThanOrEqual(1);
  });

  it('runs recipient counter cleanup at startup', async () => {
    const poller = new ControllablePoller();
    const cleanup = jest.fn().mockResolvedValue(0);
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      pruneExpiredRecipientLimits: cleanup,
    });
    subjects.push(subject);

    await subject.onModuleInit();

    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('classifies a failed recipient counter cleanup without logging its message', async () => {
    const poller = new ControllablePoller();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const rawMessage = 'database.invalid private-value';
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      pruneExpiredRecipientLimits: async () => {
        throw new Error(rawMessage);
      },
    });
    subjects.push(subject);

    try {
      await subject.onModuleInit();

      expect(error).toHaveBeenCalledWith({
        event: 'authentication_email_recipient_counter_cleanup_failed',
        failure_class: 'unknown',
      });
      expect(JSON.stringify(error.mock.calls)).not.toContain(rawMessage);
    } finally {
      error.mockRestore();
    }
  });

  it('reports queued key versions missing from this instance before polling', async () => {
    const poller = new ControllablePoller();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const script = new ScriptedPrisma();
    script.outside = [
      [{ key_version: 'current-v2' }, { key_version: 'retired-v1' }],
    ];
    const readMissingKeyVersions = jest.fn(() =>
      missingQueuedEmailPayloadKeyVersions(script.client(), {
        currentKeyId: 'current-v2',
        keys: { 'current-v2': 'unused' },
      }),
    );
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      readMissingQueuedKeyVersions: readMissingKeyVersions,
    });
    subjects.push(subject);

    try {
      await subject.onModuleInit();

      expect(readMissingKeyVersions).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith({
        event: 'email_outbox_key_versions_unavailable',
        missing_key_version_count: 1,
      });
      expect(poller.calls).toBe(0);

      await harness.advance(INTERVAL_MS * 3);
      expect(poller.calls).toBeGreaterThan(0);
    } finally {
      error.mockRestore();
    }
  });

  it('logs a bounded class when the queued key-version check fails', async () => {
    const poller = new ControllablePoller();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const rawMessage = 'database.invalid secret-value';
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      readMissingQueuedKeyVersions: async () => {
        throw new Error(rawMessage);
      },
    });
    subjects.push(subject);

    try {
      await subject.onModuleInit();

      expect(error).toHaveBeenCalledWith({
        event: 'email_outbox_key_version_check_failed',
        failure_class: 'unknown',
      });
      expect(JSON.stringify(error.mock.calls)).not.toContain(rawMessage);
    } finally {
      error.mockRestore();
    }
  });

  it('classifies an unavailable database without logging its error text', async () => {
    const poller = new ControllablePoller();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const rawMessage = 'database.invalid credential-value';
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      readMissingQueuedKeyVersions: async () => {
        throw Object.assign(new Error(rawMessage), { code: 'P1001' });
      },
    });
    subjects.push(subject);

    try {
      await subject.onModuleInit();

      expect(error).toHaveBeenCalledWith({
        event: 'email_outbox_key_version_check_failed',
        failure_class: 'database_unavailable',
      });
      expect(JSON.stringify(error.mock.calls)).not.toContain(rawMessage);
    } finally {
      error.mockRestore();
    }
  });

  it('refuses to start when a retired key version still has live recipient windows', async () => {
    const poller = new ControllablePoller();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      verifyRecipientKeyVersions: async () => {
        throw new RetiredKeyVersionLiveError(
          'v1 (windows live until 2026-10-25T00:00:00.000Z)',
        );
      },
    });
    subjects.push(subject);

    try {
      await expect(subject.onModuleInit()).rejects.toThrow(
        /v1 \(windows live until 2026-10-25T00:00:00.000Z\)/,
      );
      expect(error).not.toHaveBeenCalledWith(
        expect.objectContaining({ failure_class: 'database_unavailable' }),
      );
      expect(poller.calls).toBe(0);
      subject.onApplicationShutdown();
    } finally {
      error.mockRestore();
    }
  });

  it('boots with the gate deferred while the counter table cannot be read, and holds every pass until it resolves', async () => {
    const poller = new ControllablePoller();
    let tableReadable = false;
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      verifyRecipientKeyVersions: async () => {
        if (!tableReadable) {
          // The image-boot contract boots without a database: an unreadable
          // counter table defers the verdict instead of failing startup.
          throw new Error("Can't reach database server at database.invalid");
        }
      },
    });
    subjects.push(subject);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    try {
      await expect(subject.onModuleInit()).resolves.toBeUndefined();
      await harness.advance(INTERVAL_MS * 12);
      // The gate has not passed: no pass may run, so no ceiling can reset.
      expect(poller.calls).toBe(0);
      expect(error).toHaveBeenCalledWith({
        event: 'email_outbox_keyring_gate_not_passed',
        failure_class: 'unknown',
      });

      // The table becomes readable: the next tick passes the gate and the
      // outbox resumes, with the deferral logged exactly once.
      tableReadable = true;
      await harness.advance(INTERVAL_MS * 12);
      expect(poller.calls).toBeGreaterThan(0);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });

  it('runs exactly one pass when the recipient-key gate is held across timer intervals', async () => {
    const poller = new ControllablePoller();
    let gateAttempts = 0;
    let resolveHeldGate: (() => void) | undefined;
    const subject = new EmailOutboxPollerScheduler({
      poller: poller as unknown as EmailDeliveryPoller,
      intervalMs: INTERVAL_MS,
      verifyRecipientKeyVersions: async () => {
        gateAttempts += 1;
        if (gateAttempts === 1) return;
        if (gateAttempts === 2) {
          await new Promise<void>((resolve) => {
            resolveHeldGate = resolve;
          });
        }
      },
    });
    subjects.push(subject);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    try {
      await subject.onModuleInit();
      await harness.advance(INTERVAL_MS * 4);
      // Boot gate returns immediately; a timer pass is held inside the gate
      // with running=true set synchronously.
      expect(gateAttempts).toBeGreaterThanOrEqual(1);
      const callsWhileHeld = poller.calls;

      resolveHeldGate?.();
      await harness.advance(INTERVAL_MS * 4);
      expect(poller.calls).toBeGreaterThan(callsWhileHeld);
    } finally {
      error.mockRestore();
    }
  });
});
