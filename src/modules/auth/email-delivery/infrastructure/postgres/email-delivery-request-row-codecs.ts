export const EMAIL_DELIVERY_REQUEST_ROW_CODECS = {
  id: 'pg/text@1',
  kind: 'pg/text@1',
  status: 'pg/text@1',
  payloadCiphertext: { codecId: 'pg/text@1', nullable: true },
  attempts: 'pg/int4@1',
  lastAttemptAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
  lastErrorCode: { codecId: 'pg/text@1', nullable: true },
  cancelReason: { codecId: 'pg/text@1', nullable: true },
  createdAt: 'pg/timestamptz-date@1',
  providerMessageId: { codecId: 'pg/text@1', nullable: true },
} as const;
