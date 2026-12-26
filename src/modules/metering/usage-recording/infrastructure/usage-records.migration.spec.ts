import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AIHUB_ENVIRONMENTS } from '@/common/request-context/aihub-environment';

describe('usage records migration', () => {
  it('creates durable one-row-per-request evidence and billing indexes', async () => {
    const migration = await readFile(
      join(
        __dirname,
        '../../../../../prisma/migrations/0005_usage_records/migration.sql',
      ),
      'utf8',
    );

    expect(migration).toContain('CREATE TABLE IF NOT EXISTS usage_records');
    expect(migration).toContain('request_id        text PRIMARY KEY');
    expect(migration).toMatch(/outcome IN[\s\S]*'internal_error'/);
    expect(migration).toMatch(/metering_status IN[\s\S]*'quota_unverified'/);
    expect(migration).toContain('billable_requests IN (0, 1)');
    expect(migration).toContain('usage_org_time_idx');
    expect(migration).toContain('usage_created_brin');
  });

  it('adds the recovery evidence columns and recovered_at stamp (#510)', async () => {
    const migration = await readFile(
      join(
        __dirname,
        '../../../../../prisma/migrations/0098_unmetered_result_recovery/migration.sql',
      ),
      'utf8',
    );

    expect(migration).toContain(
      'ALTER TABLE idempotency_records\n  ADD COLUMN metering_evidence jsonb',
    );
    expect(migration).toContain(
      'ALTER TABLE speaking_grading_jobs\n  ADD COLUMN metering_evidence jsonb',
    );
    expect(migration).toContain(
      'ALTER TABLE usage_records\n  ADD COLUMN recovered_at timestamptz',
    );
  });

  it('checks usage_records.environment against the declared set without a deploy-time scan (#242)', async () => {
    const addCheck = await readFile(
      join(
        __dirname,
        '../../../../../prisma/migrations/0119_usage_records_environment_check/migration.sql',
      ),
      'utf8',
    );
    const validateCheck = await readFile(
      join(
        __dirname,
        '../../../../../prisma/migrations/0120_validate_usage_records_environment_check/migration.sql',
      ),
      'utf8',
    );

    const declared = addCheck.match(
      /CHECK \(environment IN \(([^)]+)\)\) NOT VALID/,
    );
    expect(declared).not.toBeNull();
    const constraintValues = [
      ...(declared?.[1] ?? '').matchAll(/'([^']+)'/g),
    ].map((match) => match[1]);
    expect(constraintValues).toEqual([...AIHUB_ENVIRONMENTS]);
    expect(validateCheck).toContain(
      'VALIDATE CONSTRAINT usage_records_environment_check',
    );
    expect(addCheck).not.toContain('VALIDATE CONSTRAINT');
  });
});
