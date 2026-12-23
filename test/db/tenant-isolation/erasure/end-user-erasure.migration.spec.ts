import type { Pool } from 'pg';

import { createTestPool } from '../../shared/database';

let pool: Pool;

const WORKFLOW_SQL = `
  INSERT INTO end_user_erasure_workflows
    (operation_id, organization_id, end_user_id, status, reason, requested_by)
  VALUES ($1, $2, $3, $4, 'support-ref', 'operator-1')
`;

beforeAll(() => {
  pool = createTestPool();
});

beforeEach(async () => {
  await pool.query(
    'TRUNCATE end_user_erasure_steps, end_user_erasure_workflows',
  );
});

afterAll(async () => {
  await pool?.end();
});

describe('end-user erasure migration (0107)', () => {
  it('creates both tables with the step primary key', async () => {
    await pool.query(WORKFLOW_SQL, ['eue_1', 'org_a', 'user_a', 'in_progress']);
    await pool.query(
      `INSERT INTO end_user_erasure_steps (operation_id, environment, step_name)
       VALUES ('eue_1', 'production', 'drain')`,
    );
    await expect(
      pool.query(
        `INSERT INTO end_user_erasure_steps (operation_id, environment, step_name)
         VALUES ('eue_1', 'production', 'drain')`,
      ),
    ).rejects.toThrow(/duplicate key|violates|check constraint/);
  });

  it('rejects a second active workflow for the same subject but allows one after completion', async () => {
    await pool.query(WORKFLOW_SQL, ['eue_1', 'org_a', 'user_a', 'in_progress']);
    await expect(
      pool.query(WORKFLOW_SQL, ['eue_2', 'org_a', 'user_a', 'action_required']),
    ).rejects.toThrow(/duplicate key|violates|check constraint/);
    await pool.query(
      `UPDATE end_user_erasure_workflows SET status = 'completed' WHERE operation_id = 'eue_1'`,
    );
    await pool.query(WORKFLOW_SQL, ['eue_2', 'org_a', 'user_a', 'in_progress']);
    // Different subject in same org, and same subject in another org, are fine.
    await pool.query(WORKFLOW_SQL, ['eue_3', 'org_a', 'user_b', 'in_progress']);
    await pool.query(WORKFLOW_SQL, ['eue_4', 'org_b', 'user_a', 'in_progress']);
  });

  it('adds a nullable end_user_id to idempotency_records', async () => {
    const result = await pool.query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_name = 'idempotency_records' AND column_name = 'end_user_id'`,
    );
    expect(result.rows).toEqual([{ is_nullable: 'YES' }]);
  });

  it('rejects unknown workflow and step status values', async () => {
    await expect(
      pool.query(WORKFLOW_SQL, ['eue_1', 'org_a', 'user_a', 'bogus']),
    ).rejects.toThrow(/duplicate key|violates|check constraint/);
    await pool.query(WORKFLOW_SQL, ['eue_1', 'org_a', 'user_a', 'in_progress']);
    await expect(
      pool.query(
        `INSERT INTO end_user_erasure_steps (operation_id, environment, step_name, status)
         VALUES ('eue_1', 'production', 'drain', 'bogus')`,
      ),
    ).rejects.toThrow(/duplicate key|violates|check constraint/);
    await expect(
      pool.query(
        `INSERT INTO end_user_erasure_steps (operation_id, environment, step_name)
         VALUES ('eue_1', 'moon', 'drain')`,
      ),
    ).rejects.toThrow(/duplicate key|violates|check constraint/);
  });
});
