import {
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import { ulid } from 'ulid';

import type {
  SpeakingV2ResultKind,
  SpeakingV2ResultOwner,
} from '@/modules/speaking/grading/application/speaking-v2-result-ownership.port';
import { PostgresSpeakingV2ResultOwnershipRepository } from '@/modules/speaking/grading/infrastructure/postgres-speaking-v2-result-ownership.repository';
import { sandboxTestDatabaseUrl, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

describe('Speaking v2 result ownership in PostgreSQL', () => {
  const client = createFixturePrismaClient(testDatabaseUrl());
  const repository = new PostgresSpeakingV2ResultOwnershipRepository(client);
  const sandboxClient = createFixturePrismaClient(sandboxTestDatabaseUrl());
  const sandboxRepository = new PostgresSpeakingV2ResultOwnershipRepository(
    sandboxClient,
  );
  const id = `shared-${ulid()}`;
  const otherOrganizationId = `org_${ulid()}`;
  const base: SpeakingV2ResultOwner = {
    organizationId: `org_${ulid()}`,
    environment: 'production' as const,
    endUserId: 'Learner-A',
  };

  beforeAll(async () => {
    for (const organizationId of [base.organizationId, otherOrganizationId]) {
      await executeRaw(
        client,
        `INSERT INTO organizations (id, name, status) VALUES ($1, $2, 'active')`,
        [organizationId, `Speaking ownership ${organizationId}`],
      );
    }
  });

  afterAll(async () => {
    await client.close();
    await sandboxClient.close();
  });

  it('erases every kind and environment for the exact Organization and End-User only, idempotently', async () => {
    const target = { ...base, endUserId: "Learner-B' OR true --" };
    const others = [
      { ...target, organizationId: otherOrganizationId },
      { ...target, endUserId: "learner-b' OR true --" },
      { ...target, endUserId: 'Learner-C' },
    ];
    const kinds: readonly SpeakingV2ResultKind[] = ['response', 'part', 'test'];
    for (const owner of [target, ...others]) {
      for (const environment of ['production', 'sandbox'] as const) {
        for (const kind of kinds) {
          await repository.record({ ...owner, environment }, kind, id);
        }
      }
    }

    await expect(repository.eraseByEndUser(target, 4)).resolves.toBe(4);
    await expect(repository.eraseByEndUser(target, 4)).resolves.toBe(2);
    await expect(repository.eraseByEndUser(target, 4)).resolves.toBe(0);
    for (const owner of [target, ...others]) {
      for (const environment of ['production', 'sandbox'] as const) {
        for (const kind of kinds) {
          await expect(
            repository.findOwnedIds({ ...owner, environment }, kind, [id]),
          ).resolves.toEqual(owner === target ? [] : [id]);
        }
      }
    }
    await repository.record(target, 'response', id);
    await expect(
      repository.findOwnedIds(target, 'response', [id]),
    ).resolves.toEqual([id]);
  });

  it('records and reads Sandbox ownership when no organizations row exists', async () => {
    const sandboxOwner: SpeakingV2ResultOwner = {
      organizationId: `org_${ulid()}`,
      environment: 'sandbox',
      endUserId: 'Learner-Sandbox',
    };
    const sandboxOrganizations = await queryRawRows<{ count: string }>(
      sandboxClient,
      `SELECT count(*) AS count FROM organizations WHERE id = $1`,
      [sandboxOwner.organizationId],
      { count: 'pg/int8@1' },
    );
    expect(sandboxOrganizations[0]?.count).toBe('0');

    await sandboxRepository.record(sandboxOwner, 'response', id);
    await expect(
      sandboxRepository.findOwnedIds(sandboxOwner, 'response', [id]),
    ).resolves.toEqual([id]);
  });

  it('isolates by Organization, End-User ID and environment, and ignores duplicate inserts', async () => {
    await repository.record(base, 'response', id);
    await repository.record(base, 'response', id);
    await expect(
      repository.findOwnedIds(base, 'response', [id]),
    ).resolves.toEqual([id]);
    await expect(
      repository.findOwnedIds(
        { ...base, organizationId: otherOrganizationId },
        'response',
        [id],
      ),
    ).resolves.toEqual([]);
    await expect(
      repository.findOwnedIds({ ...base, endUserId: 'learner-a' }, 'response', [
        id,
      ]),
    ).resolves.toEqual([]);
    await expect(
      repository.findOwnedIds(
        { ...base, environment: 'sandbox' as const },
        'response',
        [id],
      ),
    ).resolves.toEqual([]);

    await repository.record(
      { ...base, organizationId: otherOrganizationId },
      'response',
      id,
    );
    await repository.record(
      { ...base, endUserId: 'learner-a' },
      'response',
      id,
    );
    await repository.record(
      { ...base, environment: 'sandbox' as const },
      'response',
      id,
    );
    await expect(
      repository.findOwnedIds({ ...base, endUserId: 'learner-a' }, 'response', [
        id,
      ]),
    ).resolves.toEqual([id]);
    await expect(
      repository.findOwnedIds(
        { ...base, environment: 'sandbox' as const },
        'response',
        [id],
      ),
    ).resolves.toEqual([id]);
    const rows = await queryRawRows<{ count: string }>(
      client,
      `SELECT count(*) AS count FROM speaking_v2_result_ownership
       WHERE organization_id = $1 AND environment = $2 AND end_user_id = $3 AND kind = $4 AND id = $5`,
      [base.organizationId, base.environment, base.endUserId, 'response', id],
      { count: 'pg/int8@1' },
    );
    expect(rows[0]?.count).toBe('1');
  });
});
