import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  EMAIL_DELIVERY_KINDS,
  type EmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  emailDeliveryStoreError,
  reportUnknownKindRows,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-request-records';
import { hasUnavailableUndeliverableListing } from '@/modules/auth/email-delivery/infrastructure/outbox-store/undeliverable-recipient-gate';
import {
  integerValue,
  oneOf,
} from '@/modules/auth/shared/infrastructure/auth-row';
import {
  type AuthSqlClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

/**
 * What an operator alerts on when dispatch stops: how many requests wait in
 * each kind, and how long the oldest has waited. Read from the table rather
 * than from the poller, so it keeps rising when no instance is dispatching.
 */
const BACKLOG_SQL = `
  SELECT CASE WHEN kind = ANY($2::text[]) THEN kind ELSE 'unknown' END AS kind,
         count(*)::int AS queued,
         EXTRACT(EPOCH FROM ($1::timestamptz - min(created_at)))::float8 AS oldest_age_seconds
  FROM email_delivery_requests
  WHERE status = 'queued'
  GROUP BY 1
`;

/** One kind's share of the queue, as the backlog metrics expose it. */
export interface EmailDeliveryBacklogRow {
  readonly kind: EmailDeliveryKind | 'unknown';
  readonly queued: number;
  readonly oldestAgeSeconds: number;
}

function toBacklogRow(value: unknown): EmailDeliveryBacklogRow {
  if (!isRecord(value)) {
    throw emailDeliveryStoreError('Email delivery backlog is invalid');
  }
  const kind =
    value['kind'] === 'unknown'
      ? 'unknown'
      : oneOf(value, 'kind', EMAIL_DELIVERY_KINDS);
  const queued = integerValue(value, 'queued'),
    oldestAgeSeconds = value['oldest_age_seconds'];
  if (
    kind === undefined ||
    queued === undefined ||
    typeof oldestAgeSeconds !== 'number' ||
    !Number.isFinite(oldestAgeSeconds)
  ) {
    throw emailDeliveryStoreError('Email delivery backlog is invalid');
  }
  // The query's clock and the database's insert clock can disagree by a little,
  // and an age is never negative.
  return { kind, queued, oldestAgeSeconds: Math.max(0, oldestAgeSeconds) };
}

export class EmailDeliveryRequestAuditReads {
  constructor(
    private readonly emailOutboxSecrets?: EmailOutboxRuntimeSecrets,
  ) {}

  async hasUnavailableUndeliverableListing(
    client: AuthSqlClient,
  ): Promise<boolean> {
    const secrets = this.emailOutboxSecrets;
    if (secrets === undefined) {
      throw internalError(
        'email outbox keyring is unavailable for the held-listing check',
      );
    }
    return hasUnavailableUndeliverableListing(client, secrets);
  }

  async backlog(
    client: AuthSqlClient,
    input: { now: Date },
  ): Promise<readonly EmailDeliveryBacklogRow[]> {
    const rows = await authQueryRows(
      client,
      BACKLOG_SQL,
      [input.now, EMAIL_DELIVERY_KINDS],
      {
        kind: 'pg/text@1',
        queued: 'pg/int4@1',
        oldest_age_seconds: 'pg/float8@1',
      },
    );
    const backlog = rows.map(toBacklogRow);
    reportUnknownKindRows(
      backlog.find((row) => row.kind === 'unknown')?.queued ?? 0,
    );
    return backlog;
  }
}
