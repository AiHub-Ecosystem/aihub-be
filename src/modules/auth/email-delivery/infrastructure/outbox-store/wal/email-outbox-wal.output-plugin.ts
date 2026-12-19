import type { Client } from 'pg';
import { PgoutputPlugin } from 'pg-logical-replication';

import { AppError } from '@/common/errors/app-error';
import {
  EMAIL_DELIVERY_WAL_PUBLICATION,
  EMAIL_DELIVERY_WAL_SETUP_TIMEOUT_MS,
  emailWalHeartbeatIntervalMs,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-wal.constants';

/**
 * Reads the effective `wal_sender_timeout` on the replication client itself,
 * before START_REPLICATION, so the schedule matches this session (#2171).
 */
export class EmailWalOutputPlugin extends PgoutputPlugin {
  constructor(
    private readonly onHeartbeatIntervalMs: (intervalMs: number) => void,
  ) {
    super({
      protoVersion: 1,
      publicationNames: [EMAIL_DELIVERY_WAL_PUBLICATION],
      messages: true,
    });
  }

  override async start(
    client: Client,
    slotName: string,
    lastLsn: string,
  ): Promise<unknown> {
    const settingsQuery = {
      text: `SELECT setting FROM pg_settings WHERE name = 'wal_sender_timeout'`,
      query_timeout: EMAIL_DELIVERY_WAL_SETUP_TIMEOUT_MS,
    };
    const result = await client.query<{ setting: string }>(settingsQuery);
    const timeoutMs = Number(result.rows[0]?.setting);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Email logical replication sender timeout is unreadable',
        retryable: true,
      });
    }
    const intervalMs = emailWalHeartbeatIntervalMs(timeoutMs);
    if (intervalMs === null) {
      throw new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Email logical replication sender timeout is unusable',
        retryable: true,
      });
    }
    this.onHeartbeatIntervalMs(intervalMs);
    return super.start(client, slotName, lastLsn);
  }
}
