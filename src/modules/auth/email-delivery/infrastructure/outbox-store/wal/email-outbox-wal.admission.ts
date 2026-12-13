import type { Logger } from '@nestjs/common';

import { EMAIL_DELIVERY_KINDS } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import {
  EMAIL_WAL_ADMISSION_KINDS,
  type EmailWalAdmissionClass,
  freeEmailWalPositions,
} from '@/modules/auth/email-delivery/application/poller/email-wal-admission.policy';
import type { EmailDispatchWalReadPort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import { recordEmailOutboxUnsupportedKind } from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';

import type { WalConnection } from './email-outbox-wal.connection';

export const RECONNECT_DELAY_MS = 5_000;
const RECONCILE_PAGE_SIZE = 100;

const RECONCILE_CLASSES = {
  startup: ['password_reset', 'protected', 'routine'],
  protected: ['password_reset', 'protected'],
  completion: ['password_reset', 'protected', 'routine'],
} as const;

// oxlint-disable-next-line typescript/promise-function-async -- hands back the timer promise unchanged
export const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

type QueuedIdsRead =
  | { readonly status: 'ids'; readonly ids: readonly string[] }
  | { readonly status: 'read_failed' | 'stale' };

export interface EmailOutboxWalAdmissionContext {
  readonly store: EmailDispatchWalReadPort;
  readonly logger: Logger;
  readonly pendingDispatchIds: Set<string>;
  readonly activeRequests: Set<string>;
  readonly routineRequests: Set<string>;
  readonly requestTimers: Map<string, NodeJS.Timeout>;
  readonly reportedUnsupportedKinds: Set<string>;
  readonly owns: (connection: WalConnection) => boolean;
  readonly isStopped: () => boolean;
  readonly scheduleDispatchBatch: () => void;
}

/**
 * Fill available positions without waiting for routine retries. While WAL
 * applies backpressure, recheck protected rows so unused reserved positions
 * remain useful even for a reset committed behind the blocked message.
 */
export async function reconcileQueuedWalRequests(
  context: EmailOutboxWalAdmissionContext,
  connection: WalConnection,
  mode: 'startup' | 'protected' | 'completion',
): Promise<void> {
  if (mode !== 'protected') connection.reconciliationPending = false;
  for (const admissionClass of RECONCILE_CLASSES[mode]) {
    while (context.owns(connection)) {
      const capacity = freeWalPositions(context, admissionClass);
      if (capacity <= 0) {
        if (mode !== 'protected') connection.reconciliationPending = true;
        break;
      }
      const limit = Math.min(RECONCILE_PAGE_SIZE, capacity);
      const read = await readQueuedWalIds(
        context,
        connection,
        {
          kinds: EMAIL_WAL_ADMISSION_KINDS[admissionClass],
          excludeIds: [
            ...new Set([
              ...context.pendingDispatchIds,
              ...context.activeRequests,
              ...context.requestTimers.keys(),
            ]),
          ],
          limit,
        },
        mode,
      );
      if (!context.owns(connection)) return;
      if (read.status !== 'ids') return;
      if (
        !read.ids.every((id) => tryAdmitWalRequest(context, id, admissionClass))
      ) {
        connection.reconciliationPending = true;
        return;
      }
      if (read.ids.length < limit) break;
    }
  }
}

/**
 * A reconciliation read that rejects keeps the interrupted admission and its
 * retry in the current handler. One failure log opens the episode and one
 * recovery log closes it, never one per five-second retry (#2220). A
 * completion-driven read leaves its retry outside the dispatch drain.
 */
export async function readQueuedWalIds(
  context: EmailOutboxWalAdmissionContext,
  connection: WalConnection,
  input: Parameters<EmailDispatchWalReadPort['queuedIds']>[0],
  mode: 'startup' | 'protected' | 'completion',
): Promise<QueuedIdsRead> {
  while (context.owns(connection)) {
    try {
      const ids = await context.store.queuedIds(input);
      if (!context.owns(connection)) return { status: 'stale' };
      connection.reportReadRecovered(input.kinds);
      return { status: 'ids', ids };
    } catch (error) {
      if (!context.owns(connection)) return { status: 'stale' };
      connection.reportReadFailed(error, input.kinds);
      if (mode === 'completion') {
        connection.reconciliationPending = true;
        connection.retryReconciliation(
          RECONNECT_DELAY_MS,
          // oxlint-disable-next-line typescript/promise-function-async -- keeps the callback's promise identity
          () => reconcileQueuedWalRequests(context, connection, 'completion'),
          () => context.owns(connection),
        );
        return { status: 'read_failed' };
      }
      await wait(RECONNECT_DELAY_MS);
    }
  }
  return { status: 'stale' };
}

export async function readWalKinds(
  context: EmailOutboxWalAdmissionContext,
  ids: readonly string[],
  connection: WalConnection,
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ids.length === 0) return new Map();
  while (context.owns(connection)) {
    try {
      return await context.store.readKinds(ids);
    } catch {
      if (!context.owns(connection)) return undefined;
      await wait(RECONNECT_DELAY_MS);
    }
  }
  return undefined;
}

/** A missing row keeps the supported path, as before. */
export function isSupportedWalKind(
  context: EmailOutboxWalAdmissionContext,
  kind: string | undefined,
): boolean {
  if (kind === undefined || EMAIL_DELIVERY_KINDS.some((k) => k === kind)) {
    return true;
  }
  recordEmailOutboxUnsupportedKind();
  if (!context.reportedUnsupportedKinds.has(kind)) {
    context.reportedUnsupportedKinds.add(kind);
    context.logger.warn({ event: 'email_outbox_unsupported_kind', kind });
  }
  return false;
}

export async function admitWalRequest(
  context: EmailOutboxWalAdmissionContext,
  id: string,
  admissionClass: EmailWalAdmissionClass,
  connection: WalConnection,
): Promise<boolean> {
  while (
    context.owns(connection) &&
    !tryAdmitWalRequest(context, id, admissionClass)
  ) {
    await reconcileQueuedWalRequests(context, connection, 'protected');
    if (!context.owns(connection)) return false;
    await wait(RECONNECT_DELAY_MS);
  }
  return context.owns(connection);
}

export function tryAdmitWalRequest(
  context: EmailOutboxWalAdmissionContext,
  id: string,
  admissionClass: EmailWalAdmissionClass,
): boolean {
  if (context.isStopped()) return false;
  if (isWalRequestTracked(context, id)) return true;
  if (freeWalPositions(context, admissionClass) <= 0) return false;
  if (admissionClass === 'routine') context.routineRequests.add(id);
  enqueueWalRequest(context, id);
  return true;
}

export function freeWalPositions(
  context: EmailOutboxWalAdmissionContext,
  admissionClass: EmailWalAdmissionClass,
): number {
  return freeEmailWalPositions(
    {
      pending: pendingWalRequestCount(context),
      routine: context.routineRequests.size,
    },
    admissionClass,
  );
}

export function isWalRequestTracked(
  context: EmailOutboxWalAdmissionContext,
  id: string,
): boolean {
  return (
    context.requestTimers.has(id) ||
    context.activeRequests.has(id) ||
    context.pendingDispatchIds.has(id)
  );
}

export function pendingWalRequestCount(
  context: EmailOutboxWalAdmissionContext,
): number {
  return (
    context.pendingDispatchIds.size +
    context.requestTimers.size +
    context.activeRequests.size
  );
}

export function enqueueWalRequest(
  context: EmailOutboxWalAdmissionContext,
  id: string,
): void {
  if (isWalRequestTracked(context, id)) return;
  context.pendingDispatchIds.add(id);
  context.scheduleDispatchBatch();
}
