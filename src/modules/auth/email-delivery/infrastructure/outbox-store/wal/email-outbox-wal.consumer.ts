import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import {
  LogicalReplicationService,
  type Pgoutput,
  type ReplicationClientConfig,
} from 'pg-logical-replication';

import { AppError } from '@/common/errors/app-error';
import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import {
  MAX_PENDING_EMAIL_REQUESTS,
  emailWalAdmissionClass,
} from '@/modules/auth/email-delivery/application/poller/email-wal-admission.policy';
import type { EmailDispatchWalReadPort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import {
  type EmailOutboxWalConsumerState,
  setEmailOutboxWalConsumerState,
} from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';
import {
  EMAIL_DELIVERY_WAL_MESSAGE_PREFIX,
  EMAIL_DELIVERY_WAL_SETUP_TIMEOUT_MS,
  isWalLsn,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-wal.constants';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';
import {
  type EmailOutboxWalAdmissionContext,
  RECONNECT_DELAY_MS,
  admitWalRequest,
  enqueueWalRequest,
  isSupportedWalKind,
  readWalKinds,
  reconcileQueuedWalRequests,
  wait,
} from './email-outbox-wal.admission';
import {
  type WalCheckpoint,
  WalConnection,
} from './email-outbox-wal.connection';
import {
  failConnection,
  flushCompletedFeedback,
  reportConnectionFailure,
  requestHeartbeat,
} from './email-outbox-wal.liveness';
import { EmailWalOutputPlugin } from './email-outbox-wal.output-plugin';

const DISPATCH_BATCH_WINDOW_MS = 100;
const MAX_PENDING_CHECKPOINTS = 1_000;
const EMAIL_REQUEST_ID = /^edr_[0-9A-HJKMNP-TV-Z]{26}$/;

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
  private readonly admissionContext: EmailOutboxWalAdmissionContext;
  private consumerState: EmailOutboxWalConsumerState | undefined;

  constructor(private readonly options: EmailOutboxWalConsumerOptions) {
    this.admissionContext = {
      store: options.store,
      logger: this.logger,
      pendingDispatchIds: this.pendingDispatchIds,
      activeRequests: this.activeRequests,
      routineRequests: this.routineRequests,
      requestTimers: this.requestTimers,
      reportedUnsupportedKinds: this.reportedUnsupportedKinds,
      owns: (connection) => this.owns(connection),
      isStopped: () => this.stopped,
      scheduleDispatchBatch: () => this.scheduleDispatchBatch(),
    };
  }

  onModuleInit(): void {
    if (this.options.enabled === false) {
      this.transitionState('disabled');
      return;
    }
    this.transitionState('starting');
    this.running = this.consume();
  }

  private isStopped(): boolean {
    return this.stopped;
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
        connectionTimeoutMillis: EMAIL_DELIVERY_WAL_SETUP_TIMEOUT_MS,
      };
      const service = new LogicalReplicationService(clientConfig, {
        acknowledge: { auto: false, timeoutSeconds: 0 },
        flowControl: { enabled: true },
      });
      const connection = new WalConnection(service, this.logger, () =>
        this.transitionState('cannot_consume'),
      );
      this.connection = connection;
      let initialize: Promise<void> | undefined;
      let heartbeatIntervalMs: number | undefined;
      let ids: string[] = [];
      service.on('start', () => {
        if (!this.owns(connection) || heartbeatIntervalMs === undefined) {
          void service.stop();
          return;
        }
        this.transitionState('active');
        connection.connectionFailureReported = false;
        connection.startHeartbeat(heartbeatIntervalMs, () =>
          requestHeartbeat(connection, () => this.owns(connection)),
        );
        initialize = reconcileQueuedWalRequests(
          this.admissionContext,
          connection,
          'startup',
        );
        // oxlint-disable-next-line typescript/promise-function-async -- returns stop()'s promise as the catch handler's result
        void initialize.catch(() => service.stop());
      });
      service.on('error', (error: unknown) =>
        this.handleConnectionError(connection, error),
      );
      service.on('heartbeat', (_lsn, _timestamp, shouldRespond) => {
        if (shouldRespond) {
          requestHeartbeat(connection, () => this.owns(connection));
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
          await reconcileQueuedWalRequests(
            this.admissionContext,
            connection,
            'protected',
          );
          if (!this.owns(connection) || !this.retentionFull(connection)) break;
          await wait(RECONNECT_DELAY_MS);
        }
        if (!this.owns(connection)) return;
        const kinds = await readWalKinds(
          this.admissionContext,
          ids,
          connection,
        );
        if (!this.owns(connection) || kinds === undefined) return;
        // A kind only a newer release knows keeps its queued row for that
        // release's reconciliation; it must not hold this checkpoint (#2005).
        const supported = ids.filter((id) =>
          isSupportedWalKind(this.admissionContext, kinds.get(id)),
        );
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
            !(await admitWalRequest(
              this.admissionContext,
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
        const confirmedLsn = await this.options.readConfirmedLsn();
        if (!isWalLsn(confirmedLsn)) {
          throw new AppError({
            code: 'INTERNAL_ERROR',
            message: 'Email logical replication safe position is unreadable',
            retryable: true,
          });
        }
        connection.lastAcknowledgedLsn = confirmedLsn;
        if (this.owns(connection)) {
          await service.subscribe(
            new EmailWalOutputPlugin((intervalMs) => {
              heartbeatIntervalMs = intervalMs;
            }),
            this.options.slotName,
          );
        }
      } catch (error) {
        // Reconnect below; never log a connection string or provider detail.
        if (!this.isStopped()) this.handleConnectionError(connection, error);
      } finally {
        if (!this.isStopped() && this.consumerState === 'active')
          connection.reportFailure();
        connection.close();
        if (this.connection === connection) this.connection = undefined;
        await service.destroy();
      }
      if (!this.isStopped()) await wait(RECONNECT_DELAY_MS);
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

  private handleConnectionError(
    connection: WalConnection,
    error: unknown,
  ): void {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === '55006'
    ) {
      this.transitionState('standby');
      return;
    }
    reportConnectionFailure(connection);
  }

  private transitionState(state: EmailOutboxWalConsumerState): void {
    if (this.consumerState === state) return;
    this.consumerState = state;
    setEmailOutboxWalConsumerState(state);
    const entry = { state };
    if (state === 'cannot_consume') {
      this.logger.error({
        event: 'email_outbox_wal_connection_failed',
        ...entry,
      });
    } else {
      this.logger.log({
        event: 'email_outbox_wal_consumer_state_changed',
        ...entry,
      });
    }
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
        if (this.isStopped()) continue;
        if (state !== undefined && state.status !== 'queued') {
          this.completeRequest(id);
        } else {
          this.scheduleRetry(id, state);
        }
      }
    } catch {
      for (const id of candidates) {
        if (!this.isStopped() && this.activeRequests.has(id))
          this.scheduleRetry(id);
      }
    } finally {
      for (const id of candidates) this.activeRequests.delete(id);
      const connection = this.connection;
      if (
        connection?.reconciliationPending === true &&
        connection.reconciliationRetryTimer === undefined &&
        !this.isStopped()
      ) {
        await reconcileQueuedWalRequests(
          this.admissionContext,
          connection,
          'completion',
        );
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
        enqueueWalRequest(this.admissionContext, id);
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
    const owns = (): boolean => this.owns(connection);
    connection.acknowledging = connection.acknowledging
      // oxlint-disable-next-line typescript/promise-function-async -- chains the flush's promise unchanged
      .then(() => flushCompletedFeedback(connection, owns))
      .catch(() => failConnection(connection, owns));
    await connection.acknowledging;
  }
}
