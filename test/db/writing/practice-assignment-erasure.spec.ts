import { ulid } from 'ulid';

import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import type { ErasureSubject as PracticeAssignmentSubject } from '@/modules/privacy/public/erasure-subject';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const ORG = 'org_practice_erasure';
const OTHER = 'org_practice_erasure_other';
const USER = 'learner-practice';

describe('Writing practice assignment erasure', () => {
  const pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  const repository = new PostgresWritingPracticeRouting(client);
  const subject: PracticeAssignmentSubject = {
    organizationId: ORG,
    endUserId: USER,
  };

  beforeAll(async () => {
    await resetIdentityTables(pool);
    for (const id of [ORG, OTHER]) {
      await pool.query(
        `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')`,
        [id],
      );
    }
    for (const [organizationId, endUserId, useDev] of [
      [ORG, USER, true],
      [ORG, USER, false],
      [ORG, USER, true],
      [ORG, 'learner-other', true],
      [OTHER, USER, false],
    ] as const) {
      await pool.query(
        `INSERT INTO writing_practice_session_assignments
           (session_key, organization_id, end_user_id, use_dev)
         VALUES ($1, $2, $3, $4)`,
        [`session_${ulid()}`, organizationId, endUserId, useDev],
      );
    }
  });

  afterAll(async () => {
    await client.close();
    await pool.end();
  });

  it('lists only the subject upstreams and erases its assignments in bounded batches', async () => {
    const upstreams = await repository.listSubjectUpstreams({
      ...subject,
      limit: 2,
    });
    expect(upstreams.truncated).toBe(true);
    expect(upstreams.upstreams).toHaveLength(2);
    await expect(repository.eraseSubjectAssignments(subject, 2)).resolves.toBe(
      2,
    );
    await expect(repository.eraseSubjectAssignments(subject, 2)).resolves.toBe(
      1,
    );
    await expect(repository.eraseSubjectAssignments(subject, 2)).resolves.toBe(
      0,
    );
    await expect(
      repository.listSubjectUpstreams({ ...subject, limit: 10 }),
    ).resolves.toEqual({ upstreams: [], truncated: false });

    const survivors = await pool.query<{
      organization_id: string;
      end_user_id: string;
    }>(
      `SELECT organization_id, end_user_id FROM writing_practice_session_assignments
       ORDER BY organization_id, end_user_id`,
    );
    expect(survivors.rows).toEqual([
      { organization_id: ORG, end_user_id: 'learner-other' },
      { organization_id: OTHER, end_user_id: USER },
    ]);
  });

  // session_key is the SHA-256 over environment, Organization, End-User, and
  // session UUID (createPracticeSessionExerciseAdapter in
  // src/downstream/writing/writing-micro-exercises.adapters.ts), so two
  // subjects cannot share a stored key (#2280 closed as not planned). The
  // DELETE's organization_id/end_user_id predicate is proven by the survivors
  // above.
});
