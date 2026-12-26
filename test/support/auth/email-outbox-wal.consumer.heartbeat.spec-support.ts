import { Logger } from '@nestjs/common';
import { LogicalReplicationService } from 'pg-logical-replication';

import {
  WalHarness,
  installFakeReplicationTransport,
  pump,
} from './email-wal-consumer.spec-support';

export {
  deferred,
  events,
  pump,
  pumpUntil,
} from './email-wal-consumer.spec-support';
export const ROUTINE = 'organization_invite_email';
export const CONFIRMED_LSN = '0/0000000A';
/** The wire form the fake connection records for CONFIRMED_LSN. */
export const ACKED_LSN = '0/A';

export type Acknowledge =
  typeof LogicalReplicationService.prototype.acknowledge;

/** Holds acknowledgements until `gate` settles, then sends them for real. */
export function holdAcknowledgements(gate: Promise<void>, onlyFirst = false) {
  const realAcknowledge = Object.getOwnPropertyDescriptor(
    LogicalReplicationService.prototype,
    'acknowledge',
  )?.value as Acknowledge;
  let held = false;
  return jest
    .spyOn(LogicalReplicationService.prototype, 'acknowledge')
    .mockImplementation(function (
      this: LogicalReplicationService,
      lsn: string,
      ping?: boolean,
    ) {
      if (onlyFirst && held) return realAcknowledge.call(this, lsn, ping);
      held = true;
      return gate.then(() => realAcknowledge.call(this, lsn, ping));
    });
}

export class HeartbeatTestContext {
  harness!: WalHarness;
  errors!: { mock: { calls: unknown[][] } } & { mockRestore: () => void };
  logs!: { mock: { calls: unknown[][] } } & { mockRestore: () => void };
  private restoreTransport: (() => void) | undefined;

  installTransport(): void {
    this.restoreTransport = installFakeReplicationTransport();
  }

  restoreTransportFn(): void {
    this.restoreTransport?.();
  }

  setup(): void {
    jest.useFakeTimers();
    this.harness = new WalHarness();
    this.errors = jest.spyOn(Logger.prototype, 'error');
    this.logs = jest.spyOn(Logger.prototype, 'log');
    this.harness.senderTimeoutMs = 6_000;
  }

  async teardown(): Promise<void> {
    // A connection waiting to reconnect holds a five-second timer; release it
    // so shutdown can finish without one.
    const stopping = this.harness.stop().catch(() => undefined);
    await jest.advanceTimersByTimeAsync(5_000);
    await stopping;
    jest.useRealTimers();
    this.errors.mockRestore();
    this.logs.mockRestore();
  }

  async reconnect(): Promise<void> {
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
  }
}

export function registerHeartbeatLifecycle(ctx: HeartbeatTestContext): void {
  beforeAll(() => ctx.installTransport());
  afterAll(() => ctx.restoreTransportFn());
  beforeEach(() => ctx.setup());
  afterEach(() => ctx.teardown());
}
