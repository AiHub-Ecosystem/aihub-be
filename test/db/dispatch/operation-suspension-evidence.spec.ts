import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { ulid } from 'ulid';

import { runOperationSuspensionCommand } from '@/cli/commands/operation-suspension';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type {
  GradeResponse,
  GradeTask1Request,
} from '@/contracts/writing/grading';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import type { DownstreamRequest } from '@/downstream/downstream.types';
import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import { PostgresOperationSuspension } from '@/modules/gateway/admission/infrastructure/operation-suspension/postgres-operation-suspension';
import { GuardedOperationDispatcher } from '@/modules/gateway/dispatch/application/dispatcher/guarded-operation-dispatcher';
import { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import { HttpOperationTransport } from '@/modules/gateway/dispatch/infrastructure/dispatcher/http-operation-dispatcher';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { metricsDispatchObserver } from '@/modules/gateway/dispatch/infrastructure/metrics-dispatch-observer';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';
import {
  gradeInput,
  gradeResponse,
} from '../../support/gateway/http-operation-dispatcher.spec-support';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createPostgresMeteringClient } from '../shared/fixtures/postgres-metering.fixture-client';

const writingAdapter: DownstreamAdapter<GradeTask1Request, GradeResponse> = {
  operation: 'writing.task1.grade',
  downstream: 'ai-writing',
  buildRequest: (input): DownstreamRequest => ({
    method: 'POST',
    path: '/task-one',
    body: {
      question: input.question,
      topic: input.chart_type,
      essay: input.essay,
      url: input.image_url,
    },
  }),
  parseResponse: (): GradeResponse => gradeResponse,
};

interface AttemptRow {
  readonly outcome: string | null;
  readonly settled_at: Date | null;
}

describe('operation suspension dispatch evidence', () => {
  const pool = createTestPool();
  const client = createPostgresMeteringClient(testDatabaseUrl());
  const attempts = new PostgresDispatchAttemptRepository(client);
  const operation = 'writing.v2.micro-exercises.grade' as const;
  const environment = 'sandbox' as const;
  const organizationId = `org_operation_suspension_${ulid()}`;
  const attemptIds: string[] = [];
  const dispatcherOrganizations: string[] = [];

  afterAll(async () => {
    await pool.query(
      'DELETE FROM dispatch_attempts WHERE attempt_id = ANY($1::uuid[])',
      [attemptIds],
    );
    await pool.query(
      'DELETE FROM dispatch_attempts WHERE organization_id = ANY($1::text[])',
      [[organizationId, ...dispatcherOrganizations]],
    );
    await pool.query(
      'DELETE FROM operation_suspensions WHERE operation = $1 AND environment = $2',
      [operation, environment],
    );
    await client.close?.();
    await pool.end();
  });

  function dispatcherOrganization(): string {
    const id = `org_suspension_dispatch_${ulid()}`;
    dispatcherOrganizations.push(id);
    return id;
  }

  async function rowsFor(organization: string): Promise<AttemptRow[]> {
    const { rows } = await pool.query<AttemptRow>(
      'SELECT outcome, settled_at FROM dispatch_attempts WHERE organization_id = $1 ORDER BY created_at',
      [organization],
    );
    return rows;
  }

  function createDispatcher(port: number, suspended: boolean) {
    const transport = new HttpOperationTransport(
      new DownstreamHttpClient(`http://127.0.0.1:${port}`),
      { mint: async () => 'token-abc' },
      [writingAdapter],
      new DownstreamCircuitBreakers(),
    );
    const policy = new DispatchAttemptPolicy(undefined, (error) =>
      transport.isRetryablePreSendConnectionFailure(error),
    );
    return new GuardedOperationDispatcher(
      transport,
      attempts,
      new SandboxAdmission(undefined, () => undefined),
      metricsDispatchObserver,
      () => undefined,
      policy,
      undefined,
      { isSuspended: async () => suspended },
      () => undefined,
      { hasActiveSignal: () => false },
      () => undefined,
    );
  }

  async function withLoopbackServer(
    handler: (request: IncomingMessage, response: ServerResponse) => void,
    run: (port: number, requests: () => number) => Promise<void>,
  ): Promise<void> {
    let count = 0;
    const server = createServer((request, response) => {
      count += 1;
      handler(request, response);
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await run(port, () => count);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  function dispatchContext(
    organization: string,
    onBeforeDownstreamSend?: () => Promise<void>,
  ) {
    return createRequestContext({
      requestId: `req_${ulid()}`,
      receivedAt: new Date(),
      deadlineMs: 10_000,
      organizationId: organization,
      scopes: [],
      environment: 'production',
      ...(onBeforeDownstreamSend === undefined
        ? {}
        : { onBeforeDownstreamSend }),
    });
  }

  it('keeps writer suspension and unresolved attempts durable across the drain read', async () => {
    await pool.query(
      `INSERT INTO operation_suspensions
         (operation, environment, suspended, revision, updated_at)
       VALUES ($1, $2, true, 1, clock_timestamp())
       ON CONFLICT (operation, environment) DO UPDATE
       SET suspended = true, revision = operation_suspensions.revision + 1,
           updated_at = clock_timestamp()`,
      [operation, environment],
    );

    const suspension = new PostgresOperationSuspension(client);
    await expect(
      suspension.getSnapshot(operation, environment),
    ).resolves.toMatchObject({
      suspended: true,
    });

    const firstAttempt = await attempts.beginAttempt({
      requestId: `req_${ulid()}`,
      organizationId,
      operation,
      environment,
      operationTimeoutMs: 60_000,
    });
    attemptIds.push(firstAttempt);
    expect(
      await attempts.getPotentiallySendingCount(operation, environment),
    ).toBe(1);

    await attempts.recordOutcome(
      organizationId,
      firstAttempt,
      'not_dispatched',
    );
    expect(
      await attempts.getPotentiallySendingCount(operation, environment),
    ).toBe(0);

    // A completed ambiguous attempt keeps its provider uncertainty but stops
    // blocking the drain once its lifecycle settles (#2346).
    const ambiguousAttempt = await attempts.beginAttempt({
      requestId: `req_${ulid()}`,
      organizationId,
      operation,
      environment,
      operationTimeoutMs: 60_000,
    });
    attemptIds.push(ambiguousAttempt);
    await attempts.recordOutcome(
      organizationId,
      ambiguousAttempt,
      'outcome_unknown',
    );
    expect(
      await attempts.getPotentiallySendingCount(operation, environment),
    ).toBe(0);
    const { rows: ambiguousRows } = await pool.query<AttemptRow>(
      'SELECT outcome, settled_at FROM dispatch_attempts WHERE attempt_id = $1',
      [ambiguousAttempt],
    );
    expect(ambiguousRows).toEqual([
      { outcome: 'outcome_unknown', settled_at: expect.any(Date) as Date },
    ]);

    // A legacy row settled before lifecycle stamps existed, and an attempt
    // whose owner was lost before settlement, both stay unconfirmed.
    const unsettledAttempt = await attempts.beginAttempt({
      requestId: `req_${ulid()}`,
      organizationId,
      operation,
      environment,
      operationTimeoutMs: 60_000,
    });
    attemptIds.push(unsettledAttempt);
    await pool.query(
      `UPDATE dispatch_attempts
       SET outcome = 'outcome_unknown', settled_at = NULL
       WHERE attempt_id = $1`,
      [unsettledAttempt],
    );
    const lostOwnerAttempt = await attempts.beginAttempt({
      requestId: `req_${ulid()}`,
      organizationId,
      operation,
      environment,
      operationTimeoutMs: 60_000,
    });
    attemptIds.push(lostOwnerAttempt);
    expect(
      await attempts.getPotentiallySendingCount(operation, environment),
    ).toBe(2);
  }, 30_000);

  it('confirms suspension after a loopback socket drop settles as outcome_unknown', async () => {
    const organization = dispatcherOrganization();
    await withLoopbackServer(
      (request, response) => {
        request.resume();
        request.on('end', () => request.socket.destroy());
        response.on('error', () => undefined);
      },
      async (port, requests) => {
        const dispatcher = createDispatcher(port, false);
        await expect(
          dispatcher.dispatch(
            'writing.task1.grade',
            gradeInput,
            dispatchContext(organization),
          ),
        ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
        expect(requests()).toBe(1);
        expect(await rowsFor(organization)).toEqual([
          { outcome: 'outcome_unknown', settled_at: expect.any(Date) as Date },
        ]);
        await expect(
          attempts.getPotentiallySendingCount(
            'writing.task1.grade',
            'production',
          ),
        ).resolves.toBe(0);

        let revision = 0n;
        const repository = {
          setSuspension: async (input: {
            suspended: boolean;
            environments: readonly ('production' | 'sandbox')[];
          }) => {
            revision += 1n;
            return {
              kind: 'changed' as const,
              snapshots: input.environments.map((env) => ({
                environment: env,
                snapshot: { suspended: input.suspended, revision },
              })),
            };
          },
          getSnapshot: async () => ({
            suspended: true,
            revision,
          }),
          getPotentiallySendingCount: (
            op: 'writing.task1.grade',
            env: 'production' | 'sandbox',
          ) => attempts.getPotentiallySendingCount(op, env),
          close: async () => undefined,
        };
        const cliInput = {
          controlPlaneDatabaseUrl: 'postgresql://control-plane',
          operation: 'writing.task1.grade',
          environment: 'production' as const,
          suspended: true,
          actorUsername: 'aihub-ops-alice',
          reason: 'Provider incident',
          repository,
          timeoutMs: 1_000,
          pollIntervalMs: 10,
          emit: () => undefined,
        };
        await expect(runOperationSuspensionCommand(cliInput)).resolves.toBe(
          'confirmed',
        );
        await expect(runOperationSuspensionCommand(cliInput)).resolves.toBe(
          'confirmed',
        );
      },
    );
  }, 30_000);

  it('settles a known response and a definite pre-send refusal', async () => {
    const knownOrganization = dispatcherOrganization();
    await withLoopbackServer(
      (request, response) => {
        request.resume();
        request.on('end', () => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(gradeResponse));
        });
      },
      async (port, requests) => {
        const dispatcher = createDispatcher(port, false);
        await expect(
          dispatcher.dispatch(
            'writing.task1.grade',
            gradeInput,
            dispatchContext(knownOrganization),
          ),
        ).resolves.toBeDefined();
        expect(requests()).toBe(1);
        expect(await rowsFor(knownOrganization)).toEqual([
          {
            outcome: 'response_received',
            settled_at: expect.any(Date) as Date,
          },
        ]);
      },
    );

    const refusedOrganization = dispatcherOrganization();
    await withLoopbackServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(gradeResponse));
      },
      async (port, requests) => {
        const dispatcher = createDispatcher(port, true);
        await expect(
          dispatcher.dispatch(
            'writing.task1.grade',
            gradeInput,
            dispatchContext(refusedOrganization),
          ),
        ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
        expect(requests()).toBe(0);
        expect(await rowsFor(refusedOrganization)).toEqual([
          { outcome: 'not_dispatched', settled_at: expect.any(Date) as Date },
        ]);
      },
    );
  }, 30_000);

  it('keeps blocking confirmation while a sender is parked before send', async () => {
    const organization = dispatcherOrganization();
    await withLoopbackServer(
      (request, response) => {
        request.resume();
        request.on('end', () => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(gradeResponse));
        });
      },
      async (port) => {
        let releaseSend: () => void = () => undefined;
        let markParked: () => void = () => undefined;
        const parked = new Promise<void>((resolve) => {
          markParked = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        const dispatcher = createDispatcher(port, false);
        const dispatching = dispatcher.dispatch(
          'writing.task1.grade',
          gradeInput,
          dispatchContext(organization, async () => {
            markParked();
            await gate;
          }),
        );
        await parked;
        await expect(
          attempts.getPotentiallySendingCount(
            'writing.task1.grade',
            'production',
          ),
        ).resolves.toBeGreaterThanOrEqual(1);
        releaseSend();
        await expect(dispatching).resolves.toBeDefined();
        expect(await rowsFor(organization)).toEqual([
          {
            outcome: 'response_received',
            settled_at: expect.any(Date) as Date,
          },
        ]);
      },
    );
  }, 30_000);
});
