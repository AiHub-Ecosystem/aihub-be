export const EMAIL_DELIVERY_WAL_MESSAGE_PREFIX = 'aihub_email_delivery';
export const EMAIL_DELIVERY_WAL_PUBLICATION = 'aihub_email_delivery';
// Bounds each startup stage so a stalled WAL connection returns to reconnect.
export const EMAIL_DELIVERY_WAL_SETUP_TIMEOUT_MS = 3_000;

export function emailDeliveryWalSlot(databaseScope: string): string {
  return databaseScope === 'sandbox'
    ? 'aihub_sandbox_email_delivery'
    : 'aihub_email_delivery';
}

const WAL_LSN = /^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/;

/** A position this consumer may advertise; never synthesized when absent (#2171). */
export function isWalLsn(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && WAL_LSN.test(value);
}

/**
 * Standby-status interval from the server's `wal_sender_timeout`, or `null`
 * when that timeout cannot carry a safe schedule (#2171).
 */
export function emailWalHeartbeatIntervalMs(timeoutMs: number): number | null {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return null;
  if (timeoutMs === 0) return 10_000;
  if (timeoutMs < 3_000) return null;
  return Math.min(timeoutMs / 3, 10_000);
}
