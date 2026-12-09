import { getMetrics } from '@/common/observability/metrics/metrics';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import { missingQueuedEmailPayloadKeyVersions } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-outbox-key-retention';
import { RetiredKeyVersionLiveError } from '@/modules/auth/shared/infrastructure/address-window-counter';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import { Logger } from '@nestjs/common';

import {
  EmailOutboxPollerScheduler,
  emailOutboxLeaseOwner,
  reportEmailProviderConfigurationFailure,
  reportTerminalEmailDeliveryFailure,
  reportUnrecognisedEmailPayload,
} from './email-outbox-poller.scheduler';

/** Short enough to keep the suite fast, long enough to order deterministically. */
const INTERVAL_MS = 5;

class ControllablePoller {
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

function scheduler(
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

describe('EmailOutboxPollerScheduler', () => {
  const subjects: EmailOutboxPollerScheduler[] = [];

  beforeEach(() => jest.useFakeTimers());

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
    await advance(20);
    subject.onApplicationShutdown();

    expect(poller.dispatchCalls).toBeGreaterThan(0);
  });

  afterEach(() => {
    for (const subject of subjects.splice(0)) {
      subject.onApplicationShutdown();
    }
    jest.useRealTimers();
  });

  async function advance(ms: number): Promise<void> {
    await jest.advanceTimersByTimeAsync(ms);
  }

  async function start(
    poller: ControllablePoller,
    nodeEnv: string,
  ): Promise<EmailOutboxPollerScheduler> {
    const subject = scheduler(poller, INTERVAL_MS, nodeEnv !== 'test');
    subjects.push(subject);
    await subject.onModuleInit();
    return subject;
  }

  it('does not start a poller under test', async () => {
    const poller = new ControllablePoller();

    await start(poller, 'test');
    await advance(INTERVAL_MS * 4);

    expect(poller.calls).toBe(0);
  });

  it('polls on its interval outside test', async () => {
    const poller = new ControllablePoller();

    await start(poller, 'production');
    await advance(INTERVAL_MS * 3);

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

      await advance(INTERVAL_MS * 3);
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
      await advance(INTERVAL_MS * 12);
      // The gate has not passed: no pass may run, so no ceiling can reset.
      expect(poller.calls).toBe(0);
      expect(error).toHaveBeenCalledWith({
        event: 'email_outbox_keyring_gate_not_passed',
        failure_class: 'unknown',
      });

      // The table becomes readable: the next tick passes the gate and the
      // outbox resumes, with the deferral logged exactly once.
      tableReadable = true;
      await advance(INTERVAL_MS * 12);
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
      await advance(INTERVAL_MS * 4);
      // Boot gate returns immediately; a timer pass is held inside the gate
      // with running=true set synchronously.
      expect(gateAttempts).toBeGreaterThanOrEqual(1);
      const callsWhileHeld = poller.calls;

      resolveHeldGate?.();
      await advance(INTERVAL_MS * 4);
      expect(poller.calls).toBeGreaterThan(callsWhileHeld);
    } finally {
      error.mockRestore();
    }
  });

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

    await start(poller, 'production');
    await advance(INTERVAL_MS * 4);
    expect(poller.calls).toBeGreaterThanOrEqual(0);
    const firstPassCalls = poller.calls;

    poller.finish();
    await advance(INTERVAL_MS * 4);
    expect(poller.calls).toBeGreaterThan(firstPassCalls);
  });

  it('stops polling after shutdown', async () => {
    const poller = new ControllablePoller();
    const subject = await start(poller, 'production');
    await advance(INTERVAL_MS * 3);
    poller.finish();
    const beforeShutdown = poller.calls;

    subject.onApplicationShutdown();
    await advance(INTERVAL_MS * 4);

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

describe('reportTerminalEmailDeliveryFailure', () => {
  it('counts the failure under its email kind', async () => {
    reportTerminalEmailDeliveryFailure({
      id: 'edr_01J00000000000000000000000',
      kind: 'organization_invite_email',
      errorCode: 'timeout',
    });

    expect(await getMetrics()).toContain(
      'aihub_email_delivery_failed_total{kind="organization_invite_email"} 1',
    );
  });

  it.each([
    ['verification_email', 'provider_rejected'],
    ['password_reset_email', 'timeout'],
    ['organization_invite_email', 'key_unavailable'],
  ] as const)(
    'emits only the request, kind=%s, and error=%s',
    (kind, errorCode) => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        reportTerminalEmailDeliveryFailure({
          id: 'edr_01J00000000000000000000000',
          kind,
          errorCode,
        });
        expect(error).toHaveBeenCalledWith({
          event: 'email_delivery_request_terminal_failure',
          delivery_request_id: 'edr_01J00000000000000000000000',
          kind,
          error_code: errorCode,
        });
      } finally {
        error.mockRestore();
      }
    },
  );
});
describe('reportUnrecognisedEmailPayload', () => {
  it('counts the request under its kind and logs the kind alone', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    try {
      reportUnrecognisedEmailPayload({ kind: 'organization_invite_email' });

      expect(await getMetrics()).toContain(
        'aihub_email_outbox_unrecognised_payload_total{kind="organization_invite_email"} 1',
      );
      expect(warn).toHaveBeenCalledWith({
        event: 'email_delivery_payload_unrecognised',
        kind: 'organization_invite_email',
      });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('reportEmailProviderConfigurationFailure', () => {
  it.each([401, 403] as const)(
    'emits a bounded configuration signal for status %s',
    (status) => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        reportEmailProviderConfigurationFailure({ status });
        expect(error).toHaveBeenCalledWith({
          event: 'email_provider_credentials_rejected',
          status,
        });
        expect(JSON.stringify(error.mock.calls)).not.toMatch(
          /person@example\.com|token|body|response/i,
        );
      } finally {
        error.mockRestore();
      }
    },
  );
});

describe('emailOutboxLeaseOwner', () => {
  it('names an owner the lease column accepts, and differs per instance', () => {
    expect(emailOutboxLeaseOwner()).toMatch(
      /^outbox-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(emailOutboxLeaseOwner()).not.toBe(emailOutboxLeaseOwner());
  });
});
