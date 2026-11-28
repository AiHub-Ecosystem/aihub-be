import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import {
  LogicalReplicationService,
  type Pgoutput,
  PgoutputPlugin,
  type ReplicationClientConfig,
} from 'pg-logical-replication';

import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/background-work-tracker';
import { AppError } from '@/common/errors/app-error';
import type { EmailDispatchWalReadPort } from '@/modules/auth/email-delivery/application/email-dispatch-store.port';
import {
  EMAIL_DELIVERY_KINDS,
  EMAIL_KIND_POLICIES,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/email-outbox-poller.scheduler';
import { recordEmailOutboxUnsupportedKind } from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';
import {
  EMAIL_DELIVERY_WAL_MESSAGE_PREFIX,
  EMAIL_DELIVERY_WAL_PUBLICATION,
} from './email-delivery-wal.constants';

const RECONNECT_DELAY_MS = 5_000;
const DISPATCH_BATCH_WINDOW_MS = 100;
const RECONCILE_PAGE_SIZE = 100;
const MAX_PENDING_CHECKPOINTS = 1_000;
const MAX_PENDING_REQUESTS = 500;
/**
 * Routine kinds stop short of the ceiling, so retry timers cannot take the
 * last positions from password-reset, verification and MFA email (#2005).
 */
const MAX_ROUTINE_PENDING_REQUESTS = 450;
const LOWEST_PROTECTED_PRIORITY_TIER = 2;
const PROTECTED_KINDS = EMAIL_DELIVERY_KINDS.filter(
  (kind) =>
    EMAIL_KIND_POLICIES[kind].priorityTier <= LOWEST_PROTECTED_PRIORITY_TIER,
);
const ROUTINE_KINDS = EMAIL_DELIVERY_KINDS.filter(
  (kind) => !PROTECTED_KINDS.includes(kind),
);
const reportedUnsupportedKinds = new Set<string>();
const EMAIL_REQUEST_ID = /^edr_[0-9A-HJKMNP-TV-Z]{26}$/;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isProtectedKind(kind: string | undefined): boolean {
  return PROTECTED_KINDS.some((protectedKind) => protectedKind === kind);
}

interface WalCheckpoint {
  readonly lsn: string;
  remaining: number;
  complete: boolean;
}

export interface EmailOutboxWalConsumerOptions {
  readonly enabled?: boolean;
  readonly applicationScope: 'production' | 'sandbox';
  readonly replicationUrl: string;
  readonly store: EmailDispatchWalReadPort;
  readonly scheduler: EmailOutboxPollerScheduler;
  readonly slotName: string;
  readonly readConfirmedLsn: () => Promise<string | null>;
}

@Injectable()
export class EmailOutboxWalConsumer
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(EmailOutboxWalConsumer.name);
  private readonly checkpoints: WalCheckpoint[] = [];
  private readonly requestCheckpoints = new Map<string, WalCheckpoint[]>();
  private readonly requestTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeRequests = new Set<string>();
  private readonly pendingDispatchIds = new Set<string>();
  private readonly routineRequests = new Set<string>();
  private dispatching = false;
  private dispatchWork: Promise<void> | undefined;
  private reconciliationPending = false;
  private stopped = false;
  private running: Promise<void> | undefined;
  private service: LogicalReplicationService | undefined;
  private acknowledging: Promise<void> = Promise.resolve();
  private lastAcknowledgedLsn: string | undefined;
  private connectionFailureReported = false;
  private dispatchTimer: NodeJS.Timeout | undefined;

  constructor(private readonly options: EmailOutboxWalConsumerOptions) {}

  onModuleInit(): void {
    if (this.options.enabled === false) return;
    this.running = this.consume();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    for (const timer of this.requestTimers.values()) clearTimeout(timer);
    this.requestTimers.clear();
    if (this.dispatchTimer !== undefined) clearTimeout(this.dispatchTimer);
    await this.service?.stop();
    await this.running;
    await this.dispatchWork;
  }

  private async consume(): Promise<void> {
    while (!this.stopped) {
      const clientConfig: ReplicationClientConfig = {
        connectionString: this.options.replicationUrl,
        replication: 'database',
        application_name:
          'aihub-be:' + this.options.applicationScope + ':email-wal',
        keepAlive: true,
      };
      const service = new LogicalReplicationService(clientConfig, {
        acknowledge: { auto: false, timeoutSeconds: 0 },
        flowControl: { enabled: true },
      });
      this.service = service;
      let initialize: Promise<void> | undefined;
      let ids: string[] = [];
      service.on('start', () => {
        this.connectionFailureReported = false;
        initialize = this.reconcileQueuedRequests();
        void initialize.catch(() => service.stop());
      });
      service.on('error', () => {
        if (this.connectionFailureReported) return;
        this.connectionFailureReported = true;
        this.logger.error({ event: 'email_outbox_wal_connection_failed' });
      });
      service.on('heartbeat', (_lsn, _timestamp, shouldRespond) => {
        const acknowledgedLsn = this.lastAcknowledgedLsn;
        if (shouldRespond && acknowledgedLsn !== undefined) {
          void this.acknowledgeKeepalive(service, acknowledgedLsn);
        }
      });
      service.on('data', async (_lsn, message: Pgoutput.Message) => {
        if (initialize === undefined) return;
        await initialize;
        if (message.tag === 'begin') {
          ids = [];
          return;
        }
        if (message.tag === 'message') {
          if (
            message.prefix === EMAIL_DELIVERY_WAL_MESSAGE_PREFIX &&
            message.transactional
          ) {
            const id = Buffer.from(message.content).toString('utf8');
            if (!EMAIL_REQUEST_ID.test(id)) {
              throw new AppError({
                code: 'INTERNAL_ERROR',
                message: 'Email delivery WAL request id is invalid',
                retryable: false,
              });
            }
            ids.push(id);
          }
          return;
        }
        if (message.tag !== 'commit') return;
        if (message.commitEndLsn === null) {
          throw new AppError({
            code: 'INTERNAL_ERROR',
            message: 'Email delivery WAL commit has no end LSN',
            retryable: false,
          });
        }
        while (
          !this.stopped &&
          (this.checkpoints.length >= MAX_PENDING_CHECKPOINTS ||
            this.requestCheckpoints.size >= MAX_PENDING_REQUESTS)
        ) {
          await this.reconcileQueuedRequests(true);
          await wait(RECONNECT_DELAY_MS);
        }
        const kinds = await this.readKinds(ids);
        if (kinds === undefined) return;
        // A kind only a newer release knows keeps its queued row for that
        // release's reconciliation; it must not hold this checkpoint (#2005).
        const supported = ids.filter((id) => this.isSupported(kinds.get(id)));
        const checkpoint: WalCheckpoint = {
          lsn: message.commitEndLsn,
          remaining: supported.length,
          complete: supported.length === 0,
        };
        this.checkpoints.push(checkpoint);
        for (const id of supported) {
          const entries = this.requestCheckpoints.get(id) ?? [];
          entries.push(checkpoint);
          this.requestCheckpoints.set(id, entries);
          if (!(await this.admit(id, isProtectedKind(kinds.get(id))))) return;
        }
        ids = [];
        await this.acknowledgeCompleted();
      });

      try {
        this.lastAcknowledgedLsn =
          (await this.options.readConfirmedLsn()) ?? '0/00000000';
        await service.subscribe(
          new PgoutputPlugin({
            protoVersion: 1,
            publicationNames: [EMAIL_DELIVERY_WAL_PUBLICATION],
            messages: true,
          }),
          this.options.slotName,
        );
      } catch {
        // Reconnect below; never log a connection string or provider detail.
      } finally {
        await service.destroy();
        if (this.service === service) this.service = undefined;
      }
      if (!this.stopped) await wait(RECONNECT_DELAY_MS);
    }
  }

  /**
   * Fill available positions without waiting for routine retries. While WAL
   * applies backpressure, recheck protected rows so unused reserved positions
   * remain useful even for a reset committed behind the blocked message.
   */
  private async reconcileQueuedRequests(protectedOnly = false): Promise<void> {
    if (!protectedOnly) this.reconciliationPending = false;
    for (const kinds of protectedOnly
      ? [PROTECTED_KINDS]
      : [PROTECTED_KINDS, ROUTINE_KINDS]) {
      const protectedKind = kinds === PROTECTED_KINDS;
      while (!this.stopped) {
        const capacity = Math.min(
          MAX_PENDING_REQUESTS - this.pendingRequestCount(),
          protectedKind
            ? MAX_PENDING_REQUESTS
            : MAX_ROUTINE_PENDING_REQUESTS - this.routineRequests.size,
        );
        if (capacity <= 0) {
          if (!protectedOnly) this.reconciliationPending = true;
          break;
        }
        const limit = Math.min(RECONCILE_PAGE_SIZE, capacity);
        const ids = await this.options.store.queuedIds({
          kinds,
          excludeIds: [
            ...new Set([
              ...this.pendingDispatchIds,
              ...this.activeRequests,
              ...this.requestTimers.keys(),
            ]),
          ],
          limit,
        });
        for (const id of ids) {
          if (!this.tryAdmit(id, protectedKind)) {
            this.reconciliationPending = true;
            return;
          }
        }
        if (ids.length < limit) break;
      }
    }
  }

  private async readKinds(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, string> | undefined> {
    if (ids.length === 0) return new Map();
    while (!this.stopped) {
      try {
        return await this.options.store.readKinds(ids);
      } catch {
        await wait(RECONNECT_DELAY_MS);
      }
    }
    return undefined;
  }

  /** A missing row keeps the supported path, as before. */
  private isSupported(kind: string | undefined): boolean {
    if (kind === undefined || EMAIL_DELIVERY_KINDS.some((k) => k === kind)) {
      return true;
    }
    recordEmailOutboxUnsupportedKind();
    if (!reportedUnsupportedKinds.has(kind)) {
      reportedUnsupportedKinds.add(kind);
      this.logger.warn({ event: 'email_outbox_unsupported_kind', kind });
    }
    return false;
  }

  private async admit(id: string, protectedKind: boolean): Promise<boolean> {
    while (!this.stopped && !this.tryAdmit(id, protectedKind)) {
      await this.reconcileQueuedRequests(true);
      await wait(RECONNECT_DELAY_MS);
    }
    return !this.stopped;
  }

  private tryAdmit(id: string, protectedKind: boolean): boolean {
    if (this.stopped) return false;
    if (this.isTracked(id)) return true;
    if (!this.hasCapacity(protectedKind)) return false;
    if (!protectedKind) this.routineRequests.add(id);
    this.enqueue(id);
    return true;
  }

  private hasCapacity(protectedKind: boolean): boolean {
    return (
      this.pendingRequestCount() < MAX_PENDING_REQUESTS &&
      (protectedKind ||
        this.routineRequests.size < MAX_ROUTINE_PENDING_REQUESTS)
    );
  }

  private isTracked(id: string): boolean {
    return (
      this.requestTimers.has(id) ||
      this.activeRequests.has(id) ||
      this.pendingDispatchIds.has(id)
    );
  }

  private pendingRequestCount(): number {
    return (
      this.pendingDispatchIds.size +
      this.requestTimers.size +
      this.activeRequests.size
    );
  }

  private enqueue(id: string): void {
    if (this.isTracked(id)) return;
    this.pendingDispatchIds.add(id);
    this.scheduleDispatchBatch();
  }

  /**
   * Hands every pending id to one claim, which ranks by kind priority, FIFO
   * and invitation fair share before taking a batch (#2005). One batch runs at
   * a time, so no id is a candidate of two claims.
   */
  private async dispatchBatch(): Promise<void> {
    if (this.stopped || this.dispatching) return;
    const candidates = [...this.pendingDispatchIds];
    if (candidates.length === 0) return;
    this.dispatching = true;
    for (const id of candidates) {
      this.pendingDispatchIds.delete(id);
      this.activeRequests.add(id);
    }
    backgroundWorkStarted();
    try {
      const claimed = new Set(
        await this.options.scheduler.dispatchRequests(candidates),
      );
      // A full batch can leave eligible ids unclaimed; they wait for the next
      // batch. A short batch means every unclaimed id was not eligible.
      let settled = candidates;
      if (claimed.size >= EmailDeliveryPoller.BATCH_SIZE) {
        settled = candidates.filter((id) => claimed.has(id));
        for (const id of candidates) {
          if (claimed.has(id)) continue;
          this.activeRequests.delete(id);
          this.pendingDispatchIds.add(id);
        }
      }
      const states = await this.options.store.readDispatchStates(settled);
      for (const id of settled) {
        const state = states.get(id);
        if (this.stopped) continue;
        if (state !== undefined && state.status !== 'queued') {
          this.completeRequest(id);
        } else {
          this.scheduleRetry(id, state);
        }
      }
    } catch {
      for (const id of candidates) {
        if (!this.stopped && this.activeRequests.has(id))
          this.scheduleRetry(id);
      }
    } finally {
      for (const id of candidates) this.activeRequests.delete(id);
      if (this.reconciliationPending && !this.stopped) {
        try {
          await this.reconcileQueuedRequests();
        } catch {
          this.reconciliationPending = true;
        }
      }
      this.dispatching = false;
      backgroundWorkSettled();
      if (this.pendingDispatchIds.size > 0) this.enqueueNextBatch();
    }
  }

  private enqueueNextBatch(): void {
    this.scheduleDispatchBatch();
  }

  private scheduleDispatchBatch(): void {
    if (this.dispatchTimer !== undefined || this.stopped) return;
    this.dispatchTimer = setTimeout(() => {
      this.dispatchTimer = undefined;
      this.dispatchWork = this.dispatchBatch();
    }, DISPATCH_BATCH_WINDOW_MS);
    this.dispatchTimer.unref();
  }

  private scheduleRetry(
    id: string,
    state?: Awaited<ReturnType<EmailDispatchWalReadPort['readDispatchState']>>,
  ): void {
    const now = Date.now();
    const retryDelay =
      state?.attempts === 1 ? 60_000 : state?.attempts === 2 ? 300_000 : 0;
    const attemptDue =
      state?.lastAttemptAt === null || state?.lastAttemptAt === undefined
        ? now
        : state.lastAttemptAt.getTime() + retryDelay;
    const due = Math.max(
      now + RECONNECT_DELAY_MS,
      attemptDue,
      state?.leaseExpiresAt?.getTime() ?? now,
    );
    this.requestTimers.set(
      id,
      setTimeout(() => {
        this.requestTimers.delete(id);
        this.enqueue(id);
      }, due - now),
    );
  }

  private completeRequest(id: string): void {
    const checkpoints = this.requestCheckpoints.get(id) ?? [];
    this.requestCheckpoints.delete(id);
    this.routineRequests.delete(id);
    for (const checkpoint of checkpoints) {
      checkpoint.remaining -= 1;
      checkpoint.complete = checkpoint.remaining === 0;
    }
    void this.acknowledgeCompleted();
  }

  private async acknowledgeCompleted(): Promise<void> {
    this.acknowledging = this.acknowledging
      .then(() => this.flushAcknowledgements())
      .catch(() => undefined);
    await this.acknowledging;
  }

  private async acknowledgeKeepalive(
    service: LogicalReplicationService,
    lsn: string,
  ): Promise<void> {
    this.acknowledging = this.acknowledging
      .then(() =>
        this.service === service
          ? service.acknowledge(lsn).then(() => undefined)
          : undefined,
      )
      .catch(() => undefined);
    await this.acknowledging;
  }

  private async flushAcknowledgements(): Promise<void> {
    const service = this.service;
    if (service === undefined) return;
    while (this.checkpoints[0]?.complete === true) {
      const checkpoint = this.checkpoints[0];
      if (!(await service.acknowledge(checkpoint.lsn))) return;
      this.lastAcknowledgedLsn = checkpoint.lsn;
      this.checkpoints.shift();
    }
  }
}
