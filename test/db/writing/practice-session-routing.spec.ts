import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { MockAgent } from 'undici/index.js';

import { runWritingPracticeDevControlCommand } from '@/cli/commands/writing/writing-practice-dev-control';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { createPracticeSessionExerciseAdapter } from '@/downstream/writing/writing-micro-exercises.adapters';
import { HttpOperationTransport } from '@/modules/gateway/dispatch/infrastructure/dispatcher/http-operation-dispatcher';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { createPrismaClient } from '@/modules/persistence/infrastructure/prisma-client';
import { sandboxTestDatabaseUrl } from '../shared/database';

const operation = createPracticeSessionExerciseAdapter.operation;
const dev = 'https://dev.test';
const production = 'https://production.test';
const databaseUrl = sandboxTestDatabaseUrl();
const response = readFileSync(
  'test/fixtures/ai-writing/micro-session-v3-gap-filling.response.json',
  'utf8',
);

function exerciseInput(sessionId: string) {
  return {
    session_id: sessionId,
    // The captured fixture is a gap_filling exercise; its plan places
    // gap_filling at index 2 (#2203 plan-index coherence).
    exercise_index: 2,
    topic: 'Environment',
    writing_task: 2,
    criterion: 'coherence_cohesion',
    error_code: 'CC03',
  } as const;
}

function slot(
  organizations: string[],
  idempotency = new InMemoryIdempotencyRepository(),
) {
  const client = createPrismaClient('integration-test', databaseUrl);
  const routing = new PostgresWritingPracticeRouting(client.prisma);
  const agent = new MockAgent();
  agent.disableNetConnect();
  const breakers = new DownstreamCircuitBreakers();
  const transport = new HttpOperationTransport(
    new DownstreamHttpClient(
      { 'ai-writing': production, 'ai-writing-practice-preview': dev },
      agent,
    ),
    { mint: async () => 'standard' },
    [createPracticeSessionExerciseAdapter],
    breakers,
    undefined,
    {
      organizationIds: new Set(organizations),
      previewTokenIssuer: { mint: async () => 'preview' },
      routing,
    },
  );
  const orchestrator = new GradingOrchestrator(
    {
      async dispatch(operationId, input, context) {
        const prepared = await transport.prepare(operationId, input, context);
        return prepared.send({ ...call, signal: context.signal });
      },
    },
    new IdempotencyService(idempotency),
  );

  return {
    routing,
    expectExercise(origin: string, observe?: (origin: string) => void) {
      agent
        .get(origin)
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, () => {
          observe?.(origin);
          return response;
        });
    },
    delayExercise(origin: string) {
      agent
        .get(origin)
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, response)
        .delay(500);
    },
    holdExercise(origin: string, started: () => void, finish: Promise<void>) {
      agent
        .get(origin)
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(async () => {
          started();
          await finish;
          return { statusCode: 200, data: response };
        });
    },
    checkRequests() {
      agent.assertNoPendingInterceptors();
    },
    exercise(sessionId: string, idempotencyKey: string) {
      return orchestrator.execute({
        operation,
        input: exerciseInput(sessionId),
        idempotencyKey,
        requestId: randomUUID(),
        receivedAt: new Date(),
        signal: call.signal,
        environment: 'sandbox',
        organizationId: 'org_qa',
        userId: 'learner',
        apiKeyId: 'ak_fixture',
        identityMode: 'declared_id',
        scopes: ['writing.exercise'],
      });
    },
    prepare(sessionId: string, organizationId = 'org_qa', userId = 'learner') {
      return transport.prepare(
        operation,
        exerciseInput(sessionId),
        createRequestContext({
          requestId: randomUUID(),
          receivedAt: new Date(),
          deadlineMs: 5_000,
          environment: 'sandbox',
          organizationId,
          userId,
          identityMode: 'declared_id',
          scopes: ['writing.exercise'],
        }),
      );
    },
    async close() {
      breakers.onApplicationShutdown();
      await Promise.all([client.close(), agent.close()]);
    },
  };
}

const call = {
  deadlineMs: 5_000,
  signal: new AbortController().signal,
  onResponseReceived: () => undefined,
};

it.each([
  [true, dev, production],
  [false, production, dev],
] as const)(
  'reopens the same exercise after replacing the slot and flipping Dev enrollment from %s',
  async (initiallyEligible, original, updated) => {
    const idempotency = new InMemoryIdempotencyRepository();
    const previous = slot(initiallyEligible ? ['org_qa'] : [], idempotency);
    const uuid = randomUUID();
    previous.expectExercise(original);
    const saved = await (async () => {
      try {
        return await previous.exercise(uuid, 'first-request');
      } finally {
        await previous.close();
      }
    })();
    const current = slot(initiallyEligible ? [] : ['org_qa'], idempotency);
    try {
      current.expectExercise(original);
      const reopened = await current.exercise(uuid, 'fresh-reopen-key');
      expect(reopened.data).toEqual(saved.data);
      expect(reopened.idempotentReplay).toBeUndefined();

      current.expectExercise(updated);
      await (await current.prepare(randomUUID())).send(call);
      current.expectExercise(updated);
      await (await current.prepare(uuid, 'org_qa', 'other_learner')).send(call);
      current.expectExercise(production);
      await (await current.prepare(uuid, 'org_other')).send(call);
    } finally {
      await current.close();
    }
  },
);

it('converges on one assignment during concurrent first dispatches from differently configured slots', async () => {
  const eligible = slot(['org_qa']);
  const outside = slot([]);
  const uuid = randomUUID();
  const observed: string[] = [];
  try {
    for (const server of [eligible, outside]) {
      for (const origin of [dev, production]) {
        server.expectExercise(origin, (target) => {
          observed.push(target);
        });
      }
    }
    const [first, second] = await Promise.all([
      eligible.prepare(uuid),
      outside.prepare(uuid),
    ]);
    await Promise.all([first.send(call), second.send(call)]);
    expect(observed).toHaveLength(2);
    expect(new Set(observed).size).toBe(1);
  } finally {
    await Promise.all([eligible.close(), outside.close()]);
  }
});

it('keeps the original upstream when the first call times out', async () => {
  const first = slot(['org_qa']);
  const replacement = slot([]);
  const uuid = randomUUID();
  try {
    first.delayExercise(dev);
    const initial = await first.prepare(uuid);
    await expect(
      initial.send({
        ...call,
        deadlineMs: 100,
        signal: AbortSignal.timeout(200),
      }),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
    first.checkRequests();
    replacement.expectExercise(dev);
    await (await replacement.prepare(uuid)).send(call);
  } finally {
    await Promise.all([first.close(), replacement.close()]);
  }
});

it('reopens a verified legacy Dev assignment and applies current policy to a fresh QA UUID', async () => {
  const operator = createPrismaClient('integration-test', databaseUrl);
  const current = slot([]);
  const oldUuid = randomUUID();
  const sessionKey = createHash('sha256')
    .update(JSON.stringify(['sandbox', 'org_qa', 'learner', oldUuid]))
    .digest('hex');
  try {
    await operator.prisma.writingPracticeSessionAssignment.create({
      data: {
        sessionKey,
        organizationId: 'org_qa',
        endUserId: 'learner',
        useDev: true,
      },
    });
    current.expectExercise(dev);
    const preserved = await (await current.prepare(oldUuid)).send(call);
    current.expectExercise(production);
    const fresh = await (await current.prepare(randomUUID())).send(call);
    expect(fresh.data).toEqual(preserved.data);
  } finally {
    await Promise.all([operator.close(), current.close()]);
  }
});

it('drains an already sent call and rejects a retry waiting to send on another slot', async () => {
  const first = slot(['org_qa']);
  const second = slot(['org_qa']);
  const started = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finishResponse = Promise.withResolvers<void>();
  let inFlight: Promise<unknown> | undefined;
  let waiting: Promise<unknown> | undefined;
  let pausing: Promise<void> | undefined;
  try {
    const uuid = randomUUID();
    const existingProduction = randomUUID();
    const outside = slot([]);
    try {
      outside.expectExercise(production);
      await (await outside.prepare(existingProduction)).send(call);
    } finally {
      await outside.close();
    }
    const prepared = await first.prepare(uuid);
    const retry = await second.prepare(uuid);
    first.holdExercise(dev, started.resolve, finishResponse.promise);
    inFlight = prepared.send(call);
    await started.promise;
    waiting = retry.send({
      ...call,
      async onAttemptAdmitted() {
        preparing.resolve();
        await release.promise;
      },
    });
    await preparing.promise;

    pausing = runWritingPracticeDevControlCommand({ databaseUrl, pause: true });
    await expectEventuallyPaused(second.routing);
    release.resolve();
    await expect(waiting).rejects.toMatchObject({
      code: 'WRITING_SESSION_RESTART_REQUIRED',
    });
    // real-timer-ok: let the separate operator command observe an unsettled send.
    await expect(
      Promise.race([
        pausing.then(() => 'confirmed'),
        new Promise((done) => setTimeout(() => done('pending'), 350)),
      ]),
    ).resolves.toBe('pending');

    finishResponse.resolve();
    await inFlight;
    await pausing;
    await expect(retry.send(call)).rejects.toMatchObject({
      code: 'WRITING_SESSION_RESTART_REQUIRED',
    });
    second.expectExercise(production);
    await (await second.prepare(randomUUID())).send(call);
    second.expectExercise(production);
    await (await second.prepare(existingProduction)).send(call);
    await runWritingPracticeDevControlCommand({ databaseUrl, pause: false });
    second.expectExercise(dev);
    await retry.send(call);
  } finally {
    release.resolve();
    finishResponse.resolve();
    await Promise.allSettled([inFlight, waiting, pausing]);
    await runWritingPracticeDevControlCommand({ databaseUrl, pause: false });
    await Promise.all([first.close(), second.close()]);
  }
});

async function expectEventuallyPaused(
  routing: PostgresWritingPracticeRouting,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const admitted = await routing.admitDevAttempt();
    if (admitted === null) return;
    await routing.finishDevAttempt(admitted);
    await new Promise((done) => setTimeout(done, 20)); // real-timer-ok: poll a live Postgres control change.
  }
  throw new Error('Writing Dev pause did not close admission');
}
