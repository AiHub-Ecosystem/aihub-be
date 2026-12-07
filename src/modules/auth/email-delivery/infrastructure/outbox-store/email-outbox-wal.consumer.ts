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

import { AppError } from '@/common/errors/app-error';
import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import type { EmailDispatchWalReadPort } from '@/modules/auth/email-delivery/application/email-dispatch-store.port';
import { EMAIL_DELIVERY_KINDS } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import {
  EMAIL_WAL_ADMISSION_KINDS,
  type EmailWalAdmissionClass,
  MAX_PENDING_EMAIL_REQUESTS,
  emailWalAdmissionClass,
  freeEmailWalPositions,
} from '@/modules/auth/email-delivery/application/poller/email-wal-admission.policy';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/email-outbox-poller.scheduler';
import { recordEmailOutboxUnsupportedKind } from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';
import {
  EMAIL_DELIVERY_WAL_MESSAGE_PREFIX,
  EMAIL_DELIVERY_WAL_PUBLICATION,
} from './email-delivery-wal.constants';
import {
  type WalCheckpoint,
  WalConnection,
} from './email-outbox-wal.connection';

const RECONNECT_DELAY_MS = 5_000;
const DISPATCH_BATCH_WINDOW_MS = 100;
const RECONCILE_PAGE_SIZE = 100;
const MAX_PENDING_CHECKPOINTS = 1_000;
const EMAIL_REQUEST_ID = /^edr_[0-9A-HJKMNP-TV-Z]{26}$/;

const RECONCILE_CLASSES = {
  startup: ['password_reset', 'protected', 'routine'],
  protected: ['password_reset', 'protected'],
  completion: ['password_reset', 'protected', 'routine'],
} as const;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

type QueuedIdsRead =
  | { readonly status: 'ids'; readonly ids: readonly string[] }
  | { readonly status: 'read_failed' | 'stale' };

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
  private readonly requestTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeRequests = new Set<string>();
  private readonly pendingDispatchIds = new Set<string>();
  private readonly routineRequests = new Set<string>();
  /** One consumer runs per process, so this keeps the warning once per kind per process. */
  private readonly reportedUnsupportedKinds = new Set<string>();
  private dispatching = false;
  private dispatchWork: Promise<void> | undefined;
  private stopped = false;
  private running: Promise<void> | undefined;
  private connection: WalConnection | undefined;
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
    this.connection?.close();
    await this.connection?.service.stop();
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
      const connection = new WalConnection(service, this.logger);
      this.connection = connection;
      let initialize: Promise<void> | undefined;
      let ids: string[] = [];
      service.on('start', () => {
        if (!this.owns(connection)) {
          void service.stop();
          return;
        }
        connection.connectionFailureReported = false;
        initialize = this.reconcileQueuedRequests(connection, 'startup');
        void initialize.catch(() => service.stop());
      });
      service.on('error', () => {
        if (connection.connectionFailureReported) return;
        connection.connectionFailureReported = true;
        this.logger.error({ event: 'email_outbox_wal_connection_failed' });
      });
      service.on('heartbeat', (_lsn, _timestamp, shouldRespond) => {
        const acknowledgedLsn = connection.lastAcknowledgedLsn;
        if (shouldRespond && acknowledgedLsn !== undefined) {
          void this.acknowledgeKeepalive(connection, acknowledgedLsn);
        }
      });
      service.on('data', async (_lsn, message: Pgoutput.Message) => {
        if (initialize === undefined) return;
        await initialize;
        if (!this.owns(connection)) return;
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
        while (this.owns(connection) && this.retentionFull(connection)) {
          await this.reconcileQueuedRequests(connection, 'protected');
          if (!this.owns(connection) || !this.retentionFull(connection)) break;
          await wait(RECONNECT_DELAY_MS);
        }
        if (!this.owns(connection)) return;
        const kinds = await this.readKinds(ids, connection);
        if (!this.owns(connection) || kinds === undefined) return;
        // A kind only a newer release knows keeps its queued row for that
        // release's reconciliation; it must not hold this checkpoint (#2005).
        const supported = ids.filter((id) => this.isSupported(kinds.get(id)));
        const checkpoint: WalCheckpoint = {
          lsn: message.commitEndLsn,
          remaining: supported.length,
          complete: supported.length === 0,
        };
        connection.checkpoints.push(checkpoint);
        for (const id of supported) {
          if (!this.owns(connection)) return;
          const entries = connection.requestCheckpoints.get(id) ?? [];
          entries.push(checkpoint);
          connection.requestCheckpoints.set(id, entries);
          if (
            !(await this.admit(
              id,
              emailWalAdmissionClass(kinds.get(id)),
              connection,
            ))
          )
            return;
        }
        ids = [];
        await this.acknowledgeCompleted(connection);
      });

      try {
        connection.lastAcknowledgedLsn =
          (await this.options.readConfirmedLsn()) ?? '0/00000000';
        if (this.owns(connection)) {
          await service.subscribe(
            new PgoutputPlugin({
              protoVersion: 1,
              publicationNames: [EMAIL_DELIVERY_WAL_PUBLICATION],
              messages: true,
            }),
            this.options.slotName,
          );
        }
      } catch {
        // Reconnect below; never log a connection string or provider detail.
      } finally {
        connection.close();
        if (this.connection === connection) this.connection = undefined;
        await service.destroy();
      }
      if (!this.stopped) await wait(RECONNECT_DELAY_MS);
    }
  }

  /** Whether this connection still owns its checkpoints and acknowledgement state. */
  private owns(connection: WalConnection): boolean {
    return (
      !this.stopped && this.connection === connection && !connection.closed
    );
  }

  private retentionFull(connection: WalConnection): boolean {
    return (
      connection.checkpoints.length >= MAX_PENDING_CHECKPOINTS ||
      connection.requestCheckpoints.size >= MAX_PENDING_EMAIL_REQUESTS
    );
  }

  /**
   * Fill available positions without waiting for routine retries. While WAL
   * applies backpressure, recheck protected rows so unused reserved positions
   * remain useful even for a reset committed behind the blocked message.
   */
  private async reconcileQueuedRequests(
    connection: WalConnection,
    mode: 'startup' | 'protected' | 'completion',
  ): Promise<void> {
    if (mode !== 'protected') connection.reconciliationPending = false;
    for (const admissionClass of RECONCILE_CLASSES[mode]) {
      while (this.owns(connection)) {
        const capacity = this.freePositions(admissionClass);
        if (capacity <= 0) {
          if (mode !== 'protected') connection.reconciliationPending = true;
          break;
        }
        const limit = Math.min(RECONCILE_PAGE_SIZE, capacity);
        const read = await this.readQueuedIds(
          connection,
          {
            kinds: EMAIL_WAL_ADMISSION_KINDS[admissionClass],
            excludeIds: [
              ...new Set([
                ...this.pendingDispatchIds,
                ...this.activeRequests,
                ...this.requestTimers.keys(),
              ]),
            ],
            limit,
          },
          mode,
        );
        if (!this.owns(connection)) return;
        if (read.status !== 'ids') return;
        if (!read.ids.every((id) => this.tryAdmit(id, admissionClass))) {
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
  private async readQueuedIds(
    connection: WalConnection,
    input: Parameters<EmailDispatchWalReadPort['queuedIds']>[0],
    mode: 'startup' | 'protected' | 'completion',
  ): Promise<QueuedIdsRead> {
    while (this.owns(connection)) {
      try {
        const ids = await this.options.store.queuedIds(input);
        if (!this.owns(connection)) return { status: 'stale' };
        connection.reportReadRecovered(input.kinds);
        return { status: 'ids', ids };
      } catch (error) {
        if (!this.owns(connection)) return { status: 'stale' };
        connection.reportReadFailed(error, input.kinds);
        if (mode === 'completion') {
          connection.reconciliationPending = true;
          connection.retryReconciliation(
            RECONNECT_DELAY_MS,
            () => this.reconcileQueuedRequests(connection, 'completion'),
            () => this.owns(connection),
          );
          return { status: 'read_failed' };
        }
        await wait(RECONNECT_DELAY_MS);
      }
    }
    return { status: 'stale' };
  }

  private async readKinds(
    ids: readonly string[],
    connection: WalConnection,
  ): Promise<ReadonlyMap<string, string> | undefined> {
    if (ids.length === 0) return new Map();
    while (this.owns(connection)) {
      try {
        return await this.options.store.readKinds(ids);
      } catch {
        if (!this.owns(connection)) return undefined;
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
    if (!this.reportedUnsupportedKinds.has(kind)) {
      this.reportedUnsupportedKinds.add(kind);
      this.logger.warn({ event: 'email_outbox_unsupported_kind', kind });
    }
    return false;
  }

  private async admit(
    id: string,
    admissionClass: EmailWalAdmissionClass,
    connection: WalConnection,
  ): Promise<boolean> {
    while (this.owns(connection) && !this.tryAdmit(id, admissionClass)) {
      await this.reconcileQueuedRequests(connection, 'protected');
      if (!this.owns(connection)) return false;
      await wait(RECONNECT_DELAY_MS);
    }
    return this.owns(connection);
  }

  private tryAdmit(
    id: string,
    admissionClass: EmailWalAdmissionClass,
  ): boolean {
    if (this.stopped) return false;
    if (this.isTracked(id)) return true;
    if (this.freePositions(admissionClass) <= 0) return false;
    if (admissionClass === 'routine') this.routineRequests.add(id);
    this.enqueue(id);
    return true;
  }

  private freePositions(admissionClass: EmailWalAdmissionClass): number {
    return freeEmailWalPositions(
      {
        pending: this.pendingRequestCount(),
        routine: this.routineRequests.size,
      },
      admissionClass,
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
      const connection = this.connection;
      if (
        connection?.reconciliationPending === true &&
        connection.reconciliationRetryTimer === undefined &&
        !this.stopped
      ) {
        await this.reconcileQueuedRequests(connection, 'completion');
      }
      this.dispatching = false;
      backgroundWorkSettled();
      if (this.pendingDispatchIds.size > 0) this.scheduleDispatchBatch();
    }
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
    const connection = this.connection;
    const checkpoints = connection?.requestCheckpoints.get(id) ?? [];
    connection?.requestCheckpoints.delete(id);
    this.routineRequests.delete(id);
    for (const checkpoint of checkpoints) {
      checkpoint.remaining -= 1;
      checkpoint.complete = checkpoint.remaining === 0;
    }
    if (connection !== undefined) void this.acknowledgeCompleted(connection);
  }

  private async acknowledgeCompleted(connection: WalConnection): Promise<void> {
    connection.acknowledging = connection.acknowledging
      .then(() => this.flushAcknowledgements(connection))
      .catch(() => undefined);
    await connection.acknowledging;
  }

  private async acknowledgeKeepalive(
    connection: WalConnection,
    lsn: string,
  ): Promise<void> {
    connection.acknowledging = connection.acknowledging
      .then(() => {
        if (!this.owns(connection)) return;
        return connection.service.acknowledge(lsn).then(() => undefined);
      })
      .catch(() => undefined);
    await connection.acknowledging;
  }

  private async flushAcknowledgements(
    connection: WalConnection,
  ): Promise<void> {
    while (connection.checkpoints[0]?.complete === true) {
      if (!this.owns(connection)) return;
      const checkpoint = connection.checkpoints[0];
      if (!(await connection.service.acknowledge(checkpoint.lsn))) return;
      if (!this.owns(connection)) return;
      connection.lastAcknowledgedLsn = checkpoint.lsn;
      connection.checkpoints.shift();
    }
  }
}
