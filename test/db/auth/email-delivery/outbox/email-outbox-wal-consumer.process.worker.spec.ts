import { createHash } from 'node:crypto';
import { ulid } from 'ulid';

import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type { EmailSenderPort } from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { recordEmailOutboxFirstHandoff } from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';
import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { EmailOutboxWalConsumer } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';
import { PostgresEmailCredentialRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-credential.repository';
import { findInvitationCredential } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import { testDatabaseUrl } from '../../../shared/database';
import { createPostgresAuthClient } from '../../postgres-auth.client';
import {
  allowInvitationEmailRateLimit,
  allowProviderOutagePermit,
  allowSendRateReservation,
} from '../email-dispatch-permits';

describe('email outbox WAL consumer process', () => {
  it('runs one consumer until the parent kills this process', async () => {
    const slotName = process.env['EMAIL_WAL_TEST_SLOT'];
    const instanceName = process.env['EMAIL_WAL_TEST_INSTANCE'];
    const holdDispatch = process.env['EMAIL_WAL_TEST_HOLD_DISPATCH'] === '1';
    if (slotName === undefined || instanceName === undefined)
      throw new Error('email WAL worker inputs are missing');

    const client = createPostgresAuthClient(testDatabaseUrl());
    const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
    const store = PostgresEmailDispatchStore.withKeyring(
      client,
      secrets,
      slotName,
    );
    const cipher = createEmailPayloadCipher(secrets);
    const sender: EmailSenderPort = {
      send: async () => ({ status: 202, retryAfter: undefined }),
    };
    const poller = new EmailDeliveryPoller(
      store,
      new PostgresEmailCredentialRepository(client, findInvitationCredential),
      cipher,
      sender,
      allowSendRateReservation,
      allowProviderOutagePermit,
      () => new Date(),
      { hash: (raw) => createHash('sha256').update(raw, 'utf8').digest('hex') },
      {
        owner: `email-wal-${ulid().toLowerCase()}`,
        invitationEmailRateLimiter: allowInvitationEmailRateLimit,
        onFirstProviderHandoff: recordEmailOutboxFirstHandoff,
      },
    );
    const scheduler = new EmailOutboxPollerScheduler({
      poller,
      enabled: false,
    });
    const dispatchRequests = scheduler.dispatchRequests.bind(scheduler);
    let dispatchHeld = false;
    const consumerScheduler = {
      dispatchRequests: async (requestIds: readonly string[]) => {
        if (holdDispatch && !dispatchHeld) {
          dispatchHeld = true;
          process.stdout.write(
            `EMAIL_WAL_DISPATCH_HELD:${requestIds.join(',')}\n`,
          );
          return new Promise<readonly string[]>(() => undefined);
        }
        try {
          const claimed = await dispatchRequests(requestIds);
          process.stdout.write(
            `EMAIL_WAL_DISPATCH_DONE:${instanceName}:${claimed.join(',')}\n`,
          );
          return claimed;
        } catch (error) {
          const errorCode = error instanceof AppError ? error.code : 'unknown';
          process.stdout.write(
            `EMAIL_WAL_DISPATCH_FAILED:${instanceName}:${errorCode}\n`,
          );
          throw error;
        }
      },
    } as unknown as EmailOutboxPollerScheduler;
    const consumer = new EmailOutboxWalConsumer({
      applicationScope: 'production',
      replicationUrl: testDatabaseUrl(),
      store,
      scheduler: consumerScheduler,
      slotName,
      readConfirmedLsn: () => store.readWalConfirmedLsn(),
    });
    consumer.onModuleInit();

    let lastState: string | undefined;
    while (true) {
      const metrics = await getMetrics();
      const state = [
        ...metrics.matchAll(
          /^aihub_email_outbox_wal_consumer_state\{state="([^"]+)"\} 1$/gm,
        ),
      ][0]?.[1];
      expect(
        state === undefined ||
          /^(?:starting|active|standby|cannot_consume|disabled)$/.test(state),
      ).toBe(true);
      if (state !== undefined && state !== lastState) {
        process.stdout.write(`EMAIL_WAL_STATE:${instanceName}:${state}\n`);
        lastState = state;
      }
      // real-timer-ok: observe live Prometheus state from the WAL consumer.
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }, 60_000);
});
