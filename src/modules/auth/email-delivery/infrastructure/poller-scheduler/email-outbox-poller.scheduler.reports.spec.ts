import { getMetrics } from '@/common/observability/metrics/metrics';
import { Logger } from '@nestjs/common';

import {
  emailOutboxLeaseOwner,
  reportEmailProviderConfigurationFailure,
  reportTerminalEmailDeliveryFailure,
  reportUnrecognisedEmailPayload,
} from './email-outbox-poller.scheduler';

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
