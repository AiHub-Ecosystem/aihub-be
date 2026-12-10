import { getMetrics } from '@/common/observability/metrics/metrics';
import '../../../../../../test/support/auth/email-delivery-metrics.spec-support';
import { sample } from '../../../../../../test/support/metrics/metric-sample';
import {
  setEmailOutboxBacklogSource,
  setEmailOutboxCancellationSource,
  setEmailOutboxWalHealthSource,
} from './email-delivery-metrics';

describe('email outbox backlog metrics', () => {
  afterEach(() => {
    setEmailOutboxBacklogSource(undefined);
  });

  it('exposes no backlog series until an outbox registers its source', async () => {
    expect(await getMetrics()).not.toContain('aihub_email_outbox_queued{');
  });

  it('reads the queue at scrape time, with zero for kinds that have nothing waiting', async () => {
    let reads = 0;
    setEmailOutboxBacklogSource(async () => {
      reads += 1;
      return [{ kind: 'verification_email', queued: 4, oldestAgeSeconds: 930 }];
    });

    expect(
      await sample('aihub_email_outbox_queued', { kind: 'verification_email' }),
    ).toBe('4');
    expect(
      await sample('aihub_email_outbox_oldest_queued_age_seconds', {
        kind: 'verification_email',
      }),
    ).toBe('930');
    expect(
      await sample('aihub_email_outbox_queued', {
        kind: 'organization_invite_email',
      }),
    ).toBe('0');
    // Each scrape reads once for both gauges, and a later scrape reads again.
    expect(reads).toBe(3);
  });

  it('counts queued rows with a kind this release does not recognize', async () => {
    setEmailOutboxBacklogSource(async () => [
      { kind: 'unknown', queued: 2, oldestAgeSeconds: 45 },
    ]);

    expect(await sample('aihub_email_outbox_queued', { kind: 'unknown' })).toBe(
      '2',
    );
    expect(
      await sample('aihub_email_outbox_oldest_queued_age_seconds', {
        kind: 'unknown',
      }),
    ).toBe('45');
  });

  it('drops the series when the queue cannot be read, rather than repeating a stale value', async () => {
    let healthy = true;
    setEmailOutboxBacklogSource(async () => {
      if (!healthy) throw new Error('database unavailable');
      return [
        { kind: 'password_reset_email', queued: 2, oldestAgeSeconds: 12 },
      ];
    });
    expect(
      await sample('aihub_email_outbox_queued', {
        kind: 'password_reset_email',
      }),
    ).toBe('2');

    healthy = false;

    expect(await getMetrics()).not.toContain('aihub_email_outbox_queued{');
  });
});

describe('email outbox WAL health metrics', () => {
  afterEach(() => {
    setEmailOutboxWalHealthSource(undefined);
  });

  it('exposes health-read failures and clears the signal after recovery', async () => {
    setEmailOutboxWalHealthSource(async () => {
      throw new Error('database unavailable');
    });
    expect(await sample('aihub_email_outbox_wal_health_read_failed')).toBe('1');

    setEmailOutboxWalHealthSource(async () => ({
      active: true,
      retainedBytes: 100,
      safeBytes: 1_000,
      status: 'reserved',
    }));
    expect(await sample('aihub_email_outbox_wal_health_read_failed')).toBe('0');
  });
});

describe('email outbox cancellation metrics', () => {
  afterEach(() => {
    setEmailOutboxCancellationSource(undefined);
  });

  it('reads durable cancellation timestamps with bounded kind and reason labels', async () => {
    setEmailOutboxCancellationSource(async () => [
      {
        kind: 'verification_email',
        reason: 'credential_expired',
        timestampSeconds: 1_797_000_000,
      },
      {
        kind: 'organization_invite_email',
        reason: 'credential_revoked',
        timestampSeconds: 1_797_000_030,
      },
    ]);

    expect(
      await sample('aihub_email_delivery_cancelled_timestamp_seconds', {
        kind: 'verification_email',
        reason: 'credential_expired',
      }),
    ).toBe('1797000000');
    expect(
      await sample('aihub_email_delivery_cancelled_timestamp_seconds', {
        kind: 'organization_invite_email',
        reason: 'credential_revoked',
      }),
    ).toBe('1797000030');
  });

  it('drops durable cancellation series if the database read fails', async () => {
    let healthy = true;
    setEmailOutboxCancellationSource(async () => {
      if (!healthy) throw new Error('database unavailable');
      return [
        {
          kind: 'verification_email',
          reason: 'credential_expired',
          timestampSeconds: 1_797_000_000,
        },
      ];
    });
    expect(
      await sample('aihub_email_delivery_cancelled_timestamp_seconds', {
        kind: 'verification_email',
        reason: 'credential_expired',
      }),
    ).toBe('1797000000');

    healthy = false;

    expect(await getMetrics()).not.toContain(
      'aihub_email_delivery_cancelled_timestamp_seconds{',
    );
  });
});
