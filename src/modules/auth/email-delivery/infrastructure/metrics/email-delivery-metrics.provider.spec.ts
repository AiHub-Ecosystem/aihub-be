import { Registry } from '@prometheus-io/client';

import { getMetrics } from '@/common/observability/metrics/metrics';
import '../../../../../../test/support/auth/email-delivery-metrics.spec-support';
import { sample } from '../../../../../../test/support/metrics/metric-sample';
import {
  recordEmailRefundOutcome,
  setEmailOutboxUndeliverableKeyHeldSource,
  setEmailProviderOutageDurationSource,
  setEmailRefundUnresolvedAgeSource,
} from './email-delivery-metrics';
import { registerEmailOutboxUndeliverableKeyHeldMetric } from './email-outbox-undeliverable-key-held-metric';

describe('email provider outage metric', () => {
  afterEach(() => {
    setEmailProviderOutageDurationSource(undefined);
  });

  it('exposes shared outage duration in seconds without labels', async () => {
    setEmailProviderOutageDurationSource(async () => 90_000);

    expect(await sample('aihub_email_provider_outage_duration_seconds')).toBe(
      '90',
    );
    expect(await getMetrics()).toContain(
      '# HELP aihub_email_provider_outage_duration_seconds',
    );
    expect(await getMetrics()).not.toMatch(
      /aihub_email_provider_outage_duration_seconds\{/,
    );
  });

  it('resets the gauge when shared outage state cannot be read', async () => {
    let healthy = true;
    setEmailProviderOutageDurationSource(async () => {
      if (!healthy) throw new Error('Redis unavailable');
      return 12_000;
    });
    expect(await sample('aihub_email_provider_outage_duration_seconds')).toBe(
      '12',
    );

    healthy = false;

    expect(await sample('aihub_email_provider_outage_duration_seconds')).toBe(
      '0',
    );
  });
});

describe('email outbox undeliverable key held gauge', () => {
  afterEach(() => {
    setEmailOutboxUndeliverableKeyHeldSource(undefined);
  });

  const GAUGE = 'aihub_email_outbox_undeliverable_key_held';
  const HELD = `${GAUGE}{check="keyring"}`;

  it('has no series until its first successful read', async () => {
    const fresh = new Registry();
    registerEmailOutboxUndeliverableKeyHeldMetric(fresh).setSource(async () => {
      throw new Error('database unavailable');
    });
    // Nothing has been read yet, so the alert must see no value rather than a
    // 0 that would read as "not held" while the keyring is unknown.
    expect(await fresh.metrics()).not.toContain(`${HELD} `);
  });

  it('reads the keyring on the first scrape instead of a placeholder 0', async () => {
    const fresh = new Registry();
    registerEmailOutboxUndeliverableKeyHeldMetric(fresh).setSource(
      async () => true,
    );
    expect(await fresh.metrics()).toContain(`${HELD} 1`);
  });

  it('has no series with no source wired, rather than a 0 reading as not held', async () => {
    setEmailOutboxUndeliverableKeyHeldSource(undefined);
    // The production scheduler always wires the keyring check, so an absent
    // series can only mean this process does not run the check at all. Reading
    // 0 there would silently say "nothing is held".
    expect(await sample(GAUGE, { check: 'keyring' })).toBeUndefined();
  });

  it('keeps the last value when the held read fails instead of reporting not-held', async () => {
    let healthy = true;
    setEmailOutboxUndeliverableKeyHeldSource(async () => {
      if (!healthy) throw new Error('database unavailable');
      return true;
    });
    expect(await getMetrics()).toContain(
      'aihub_email_outbox_undeliverable_key_held{check="keyring"} 1',
    );
    healthy = false;
    expect(await getMetrics()).toContain(
      'aihub_email_outbox_undeliverable_key_held{check="keyring"} 1',
    );
    setEmailOutboxUndeliverableKeyHeldSource(async () => false);
    expect(await getMetrics()).toContain(
      'aihub_email_outbox_undeliverable_key_held{check="keyring"} 0',
    );
  });
});

describe('email refund outcome metrics', () => {
  afterEach(() => {
    setEmailRefundUnresolvedAgeSource(undefined);
  });

  it('counts bounded refund outcomes by kind and state', async () => {
    const before = Number(
      (await sample('aihub_email_refund_outcomes_total', {
        kind: 'verification_email',
        state: 'committed',
      })) ?? 0,
    );

    recordEmailRefundOutcome('verification_email', 'committed');
    recordEmailRefundOutcome('verification_email', 'unresolved');
    recordEmailRefundOutcome('verification_email', 'refused');

    expect(
      await sample('aihub_email_refund_outcomes_total', {
        kind: 'verification_email',
        state: 'committed',
      }),
    ).toBe(String(before + 1));
    expect(await getMetrics()).not.toMatch(
      /aihub_email_refund_outcomes_total\{[^}]*(request|recipient|owner|generation)=/i,
    );
  });

  it('reads unresolved refund age from durable samples and clears on read failure', async () => {
    let healthy = true;
    setEmailRefundUnresolvedAgeSource(async () => {
      if (!healthy) throw new Error('database unavailable');
      return [
        { kind: 'verification_email', oldestAgeSeconds: 720 },
        { kind: 'unknown', oldestAgeSeconds: 900 },
      ];
    });

    expect(
      await sample('aihub_email_refund_unresolved_age_seconds', {
        kind: 'verification_email',
      }),
    ).toBe('720');
    expect(
      await sample('aihub_email_refund_unresolved_age_seconds', {
        kind: 'unknown',
      }),
    ).toBe('900');
    expect(
      await sample('aihub_email_refund_unresolved_age_seconds', {
        kind: 'password_reset_email',
      }),
    ).toBe('0');

    healthy = false;

    expect(await getMetrics()).not.toContain(
      'aihub_email_refund_unresolved_age_seconds{',
    );
  });
});
