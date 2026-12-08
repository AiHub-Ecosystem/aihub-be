import { Logger } from '@nestjs/common';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  EMAIL_DELIVERY_CANCEL_REASONS,
  EMAIL_DELIVERY_ERROR_CODES,
  EMAIL_DELIVERY_KINDS,
  EMAIL_DELIVERY_REQUEST_STATUSES,
  EMAIL_REFUND_UNKNOWN_REASONS,
  type EmailDeliveryKind,
  type EmailDeliveryRequestRecord,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  dateValue,
  integerValue,
  nullableDateValue,
  nullableOneOf,
  nullableStringValue,
  oneOf,
  stringValue,
} from '@/modules/auth/shared/infrastructure/auth-row';

export function emailDeliveryStoreError(message: string): AppError {
  return new AppError({ code: 'INTERNAL_ERROR', message, retryable: false });
}

const logger = new Logger('EmailOutboxDispatch');
let lastReportedUnknownKindCount = 0;

export function reportUnknownKindRows(count: number): void {
  if (count === lastReportedUnknownKindCount) return;
  lastReportedUnknownKindCount = count;
  if (count > 0) {
    logger.warn({
      event: 'email_outbox_unrecognised_kind_rows_skipped',
      count,
    });
  }
}

function isKnownEmailDeliveryKind(value: unknown): value is EmailDeliveryKind {
  return (
    typeof value === 'string' &&
    EMAIL_DELIVERY_KINDS.some((kind) => kind === value)
  );
}

export function toKnownRecords(
  rows: readonly Record<string, unknown>[],
): readonly EmailDeliveryRequestRecord[] {
  const records: EmailDeliveryRequestRecord[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (
      typeof row['kind'] === 'string' &&
      !isKnownEmailDeliveryKind(row['kind'])
    ) {
      skipped += 1;
      continue;
    }
    records.push(toRecord(row));
  }
  reportUnknownKindRows(skipped);
  return records;
}

/**
 * Every column crosses a reader, so a row the table could not have produced is
 * refused rather than asserted into a record. The error code and cancellation
 * reason are the two columns whose vocabulary the check constraint only bounds
 * by shape, so they are validated against the same lists the port declares.
 */
export function toRecord(value: unknown): EmailDeliveryRequestRecord {
  if (!isRecord(value)) {
    throw emailDeliveryStoreError('Email delivery request is invalid');
  }

  const id = stringValue(value, 'id');
  const kind = oneOf(value, 'kind', EMAIL_DELIVERY_KINDS);
  const status = oneOf(value, 'status', EMAIL_DELIVERY_REQUEST_STATUSES);
  const payloadCiphertext = nullableStringValue(value, 'payloadCiphertext');
  const attempts = integerValue(value, 'attempts');
  const lastAttemptAt = nullableDateValue(value, 'lastAttemptAt');
  const lastErrorCode = nullableOneOf(
    value,
    'lastErrorCode',
    EMAIL_DELIVERY_ERROR_CODES,
  );
  const cancelReason = nullableOneOf(
    value,
    'cancelReason',
    EMAIL_DELIVERY_CANCEL_REASONS,
  );
  const outcomeUnknownReason =
    value['outcomeUnknownReason'] === undefined
      ? undefined
      : nullableOneOf(
          value,
          'outcomeUnknownReason',
          EMAIL_REFUND_UNKNOWN_REASONS,
        );
  const createdAt = dateValue(value, 'createdAt');
  const completedAt = nullableDateValue(value, 'completedAt');
  const providerMessageId =
    nullableStringValue(value, 'providerMessageId') ?? null;
  const reservationGeneration =
    value['reservationGeneration'] === undefined
      ? undefined
      : integerValue(value, 'reservationGeneration');
  const refundCommittedAt =
    value['refundCommittedAt'] === undefined
      ? undefined
      : nullableDateValue(value, 'refundCommittedAt');

  if (
    id === undefined ||
    kind === undefined ||
    status === undefined ||
    payloadCiphertext === undefined ||
    attempts === undefined ||
    lastAttemptAt === undefined ||
    createdAt === undefined ||
    completedAt === undefined ||
    lastErrorCode === undefined ||
    cancelReason === undefined ||
    (value['reservationGeneration'] !== undefined &&
      reservationGeneration === undefined) ||
    (value['refundCommittedAt'] !== undefined &&
      refundCommittedAt === undefined)
  ) {
    throw emailDeliveryStoreError('Email delivery request is invalid');
  }

  return {
    id,
    kind,
    status,
    payloadCiphertext,
    attempts,
    lastAttemptAt,
    lastErrorCode,
    cancelReason,
    createdAt,
    completedAt,
    ...(outcomeUnknownReason === undefined ? {} : { outcomeUnknownReason }),
    ...(providerMessageId === null ? {} : { providerMessageId }),
    ...(reservationGeneration === undefined ? {} : { reservationGeneration }),
    ...(refundCommittedAt === undefined ? {} : { refundCommittedAt }),
  };
}
