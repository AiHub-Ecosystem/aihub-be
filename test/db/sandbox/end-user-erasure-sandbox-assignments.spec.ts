import type { Pool } from 'pg';

import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import {
  createSandboxTestPool,
  sandboxTestDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

// #2259: the assignment erasure runs in the Sandbox tier only (ADR-0244), so
// the real store is proven against the Sandbox runtime database.

const ORG = 'org_sandbox_assignment_erasure';
const USER = 'learner-sandbox';

describe('Writing practice assignment erasure in Sandbox', () => {
  let pool: Pool;
  let client: ReturnType<typeof createFixturePrismaClient>;
  let repository: PostgresWritingPracticeRouting;

  beforeAll(async () => {
    pool = createSandboxTestPool();
    client = createFixturePrismaClient(sandboxTestDatabaseUrl());
    repository = new PostgresWritingPracticeRouting(client);
    await pool.query(
      `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG],
    );
    await pool.query(
      `INSERT INTO writing_practice_session_assignments
         (session_key, organization_id, end_user_id, use_dev)
       VALUES ('session_sandbox_subject', $1, $2, true),
              ('session_sandbox_other', $1, 'learner-other', false)
       ON CONFLICT (session_key) DO NOTHING`,
      [ORG, USER],
    );
  });

  afterAll(async () => {
    await pool.query(
      'DELETE FROM writing_practice_session_assignments WHERE organization_id = $1',
      [ORG],
    );
    await client.close();
    await pool.end();
  });

  it('erases only the subject assignments in the Sandbox database', async () => {
    await expect(
      repository.eraseSubjectAssignments(
        { organizationId: ORG, endUserId: USER },
        10,
      ),
    ).resolves.toBe(1);
    const survivors = await pool.query<{ end_user_id: string }>(
      `SELECT end_user_id FROM writing_practice_session_assignments
       WHERE organization_id = $1 ORDER BY end_user_id`,
      [ORG],
    );
    expect(survivors.rows).toEqual([{ end_user_id: 'learner-other' }]);
  });
});
