import type { Pool } from 'pg';

import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { endUserErasureStepExecutors } from '@/modules/privacy/application/end-user-erasure-step-executors';
import { RunEndUserErasureSweep } from '@/modules/privacy/application/run-end-user-erasure-sweep';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { SHARED_OPERATION } from './fixtures';

const ORG = 'org_e2e_erasure';
const OTHER_ORG = 'org_e2e_erasure_other';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-a' };
const OTHER_SUBJECT = { organizationId: ORG, endUserId: 'learner-b' };
const SAME_ID_OTHER_ORG = {
  organizationId: OTHER_ORG,
  endUserId: 'learner-a',
};

describe('end-user erasure across Production and Sandbox databases', () => {
  const control: Pool = createTestPool();
  const controlClient = createFixturePrismaClient(testDatabaseUrl());
  const store = new PostgresEndUserErasureRepository(controlClient);
  const idempotency = new PostgresIdempotencyRepository(controlClient);

  beforeAll(async () => {
    await control.query(
      `INSERT INTO organizations (id, name, status)
       VALUES ($1, $1, 'active'), ($2, $2, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG, OTHER_ORG],
    );
  });

  afterAll(async () => {
    await controlClient.close();
    await control.end();
  });

  async function record(
    requestId: string,
    subject: typeof SUBJECT,
  ): Promise<void> {
    const input = {
      organizationId: subject.organizationId,
      operation: SHARED_OPERATION,
      actorScope: subject.endUserId,
      endUserId: subject.endUserId,
      idempotencyKey: `key_${requestId}`,
      fingerprintHex: 'a'.repeat(64),
      requestId,
      expiresAt: new Date(Date.now() + 86_400_000),
    };
    await idempotency.reserve(input);
    await idempotency.complete({
      ...input,
      responseStatus: 200,
      responseBody: { marker: requestId },
      meteringEvidence: { actorId: subject.endUserId },
    });
  }

  it('fences only A, converges both environments, and leaves B and another Organization intact', async () => {
    const started = await store.start({
      ...SUBJECT,
      reason: 'e2e-support-reference',
      requestedBy: 'operator',
    });
    await expect(store.isFenced(SUBJECT)).resolves.toBe(true);
    await expect(store.isFenced(OTHER_SUBJECT)).resolves.toBe(false);
    await expect(store.isFenced(SAME_ID_OTHER_ORG)).resolves.toBe(false);

    await record('req_a', SUBJECT);
    await record('req_b', OTHER_SUBJECT);
    await record('req_other_org', SAME_ID_OTHER_ORG);
    const steps = endUserErasureStepExecutors({
      idempotency: {
        countPending: async () => 0,
        eraseBatch: async (subject, limit) => {
          const rows = await control.query(
            `DELETE FROM idempotency_records WHERE end_user_id = $1
             AND organization_id = $2 RETURNING request_id`,
            [subject.endUserId, subject.organizationId],
          );
          return Math.min(rows.rowCount ?? 0, limit);
        },
      },
      chartUploads: { execute: async () => ({ erased: 0, pending: 0 }) },
      speakingAudio: { execute: async () => ({ erased: 0, pending: 0 }) },
      speakingJobs: { execute: async () => 0 },
      speakingOwnership: { execute: async () => 0 },
      usage: { anonymizeActorBatch: async () => 0 },
      practice: {
        listSubjectUpstreams: async () => [],
        eraseSubjectAssignments: async () => 0,
      },
      writingProvider: async () => ({ kind: 'completed', evidence: {} }),
      now: () => new Date(Date.now() + 120_000),
    });
    for (let round = 0; round < 12; round += 1) {
      for (const environment of [
        'sandbox',
        'production',
        'control_plane',
      ] as const) {
        await new RunEndUserErasureSweep(store, steps).run(
          environment,
          'e2e-worker',
          20,
        );
      }
    }
    const status = await store.status(SUBJECT);
    expect(status?.operationId).toBe(started.operationId);
    expect(
      status?.steps.find((step) => step.stepName === 'speaking_grading_jobs')
        ?.status,
    ).toBe('pending');
    expect(
      status?.steps.find((step) => step.stepName === 'speaking_provider')
        ?.lastErrorCode,
    ).toBe('no_provider_contract');
    expect(status?.status).toBe('action_required');

    const rows = await control.query<{ request_id: string }>(
      'SELECT request_id FROM idempotency_records ORDER BY request_id',
    );
    expect(rows.rows.map((row) => row.request_id)).toEqual([
      'req_b',
      'req_other_org',
    ]);
  });
});
