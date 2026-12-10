import { getMetrics, registry } from '@/common/observability/metrics/metrics';
import { sample } from '../../../../../../test/support/metrics/metric-sample';
import {
  recordEmailDeliveryFailed,
  recordEmailOutboxBackpressureRefusal,
  recordEmailOutboxFirstHandoff,
  recordEmailOutboxUnrecognisedPayload,
  recordEmailProviderMessageIdParseError,
  registerEmailDeliveryMetrics,
} from './email-delivery-metrics';

import {
  EMAIL_BACKPRESSURE_KINDS,
  EMAIL_DELIVERY_KINDS,
} from '../../../../../../test/support/auth/email-delivery-metrics.spec-support';

describe('email delivery failure series before any failure', () => {
  it.each([
    'verification_email',
    'password_reset_email',
    'organization_invite_email',
    'mfa_enabled_notification',
    'mfa_removed_notification',
    'api_key_near_expiry_notification',
  ])(
    'exposes %s at zero, so its first failure is an increase',
    async (kind) => {
      registry.resetMetrics();
      registerEmailDeliveryMetrics(
        EMAIL_DELIVERY_KINDS,
        EMAIL_BACKPRESSURE_KINDS,
      );

      expect(await getMetrics()).toContain(
        `aihub_email_delivery_failed_total{kind="${kind}"} 0`,
      );
    },
  );
});

describe('email delivery failure metric', () => {
  it('counts an exhausted delivery request under its email kind', async () => {
    recordEmailDeliveryFailed('organization_invite_email');

    expect(
      await sample('aihub_email_delivery_failed_total', {
        kind: 'organization_invite_email',
      }),
    ).toBe('1');
  });

  it('has no series for a cancelled request, which is not a failure', async () => {
    recordEmailDeliveryFailed('verification_email');

    expect(await getMetrics()).not.toContain(
      'aihub_email_delivery_failed_total{kind="cancelled"}',
    );
  });
});

describe('provider acceptance metric', () => {
  it('counts first provider handoffs by bounded email kind', async () => {
    recordEmailOutboxFirstHandoff({
      kind: 'verification_email',
      latencyMs: 100,
    });
    expect(
      await sample('aihub_email_outbox_provider_accepted_total', {
        kind: 'verification_email',
      }),
    ).toBe('1');
  });
});

describe('email outbox unrecognised payload metric', () => {
  it('counts a payload only a newer release can open under its email kind and nothing else', async () => {
    recordEmailOutboxUnrecognisedPayload('organization_invite_email');
    recordEmailOutboxUnrecognisedPayload('organization_invite_email');

    expect(
      await sample('aihub_email_outbox_unrecognised_payload_total', {
        kind: 'organization_invite_email',
      }),
    ).toBe('2');
    expect(await getMetrics()).not.toMatch(
      /aihub_email_outbox_unrecognised_payload_total\{[^}]*(email|token|role)=/,
    );
  });
});

describe('email provider message ID parse metric', () => {
  it('counts missing and malformed IDs by bounded reason and email kind', async () => {
    recordEmailProviderMessageIdParseError('verification_email', 'missing');
    recordEmailProviderMessageIdParseError('verification_email', 'malformed');

    expect(
      await sample('aihub_email_provider_message_id_parse_error_total', {
        kind: 'verification_email',
        reason: 'missing',
      }),
    ).toBe('1');
    expect(
      await sample('aihub_email_provider_message_id_parse_error_total', {
        kind: 'verification_email',
        reason: 'malformed',
      }),
    ).toBe('1');
    expect(await getMetrics()).not.toMatch(
      /aihub_email_provider_message_id_parse_error_total\{[^}]*(recipient|message|content)=/,
    );
  });
});

describe('email outbox backpressure metric', () => {
  it.each([
    'verification_email',
    'password_reset_email',
    'organization_invite_email',
  ])(
    'exposes %s at zero, so its first refusal is an increase',
    async (kind) => {
      registry.resetMetrics();
      registerEmailDeliveryMetrics(
        EMAIL_DELIVERY_KINDS,
        EMAIL_BACKPRESSURE_KINDS,
      );

      expect(await getMetrics()).toContain(
        `aihub_email_outbox_backpressure_refusals_total{kind="${kind}"} 0`,
      );
    },
  );

  it('counts a refusal under the kind of the route', async () => {
    const before = Number(
      (await sample('aihub_email_outbox_backpressure_refusals_total', {
        kind: 'password_reset_email',
      })) ?? 0,
    );

    recordEmailOutboxBackpressureRefusal('password_reset_email');

    expect(
      await sample('aihub_email_outbox_backpressure_refusals_total', {
        kind: 'password_reset_email',
      }),
    ).toBe(String(before + 1));
  });
});
