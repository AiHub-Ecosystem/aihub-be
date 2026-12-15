import { Prisma } from '@prisma-client/client';

import type { UsageRecord } from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { createFakePrismaMeteringClient } from '../../../../../../test/support/metering/metering.service.spec-support';
import { PostgresUsageRepository } from './postgres-usage.repository';

const record: UsageRecord = {
  requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  actorId: 'student_123',
  service: 'writing',
  operation: 'writing.task1.grade',
  environment: 'production',
  outcome: 'success',
  httpStatus: 200,
  billableRequests: 1,
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  models: [{ provider: 'provider-y', name: 'model-x' }],
  meteringStatus: 'complete',
  totalMs: 100,
  downstreamMs: 80,
  aiProcessingMs: 70,
  billingBasis: 'response',
};

describe('PostgresUsageRepository', () => {
  it('inserts the record directly, skipping duplicates', async () => {
    const { client, createMany } =
      createFakePrismaMeteringClient('usageRecord');
    await new PostgresUsageRepository(client).insert(record);

    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          requestId: record.requestId,
          organizationId: record.organizationId,
          apiKeyId: record.apiKeyId,
          actorId: record.actorId,
          service: record.service,
          operation: record.operation,
          environment: record.environment,
          outcome: record.outcome,
          httpStatus: record.httpStatus,
          errorCode: null,
          billableRequests: record.billableRequests,
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          models: [{ provider: 'provider-y', name: 'model-x' }],
          meteringStatus: record.meteringStatus,
          totalMs: record.totalMs,
          downstreamMs: record.downstreamMs,
          aiProcessingMs: record.aiProcessingMs,
          billingBasis: record.billingBasis,
          recoveredAt: null,
        },
      ],
      skipDuplicates: true,
    });
  });

  it('stores an absent model list as SQL NULL, not a JSON null', async () => {
    const { client, createMany } =
      createFakePrismaMeteringClient('usageRecord');
    const { models: _models, ...withoutModels } = record;
    await new PostgresUsageRepository(client).insert(withoutModels);

    expect(createMany.mock.calls[0]?.[0]).toMatchObject({
      data: [{ models: Prisma.DbNull }],
    });
  });

  it('stamps recovered_at only on a recovered record', async () => {
    const { client, createMany } =
      createFakePrismaMeteringClient('usageRecord');
    const recoveredAt = new Date('2026-12-14T00:05:00.000Z');
    await new PostgresUsageRepository(client).insert({
      ...record,
      recoveredAt,
    });

    expect(createMany.mock.calls[0]?.[0]).toMatchObject({
      data: [{ recoveredAt }],
    });
  });

  it('surfaces a database failure instead of silently accepting it', async () => {
    const failure = new Error('connection terminated');
    const { client } = createFakePrismaMeteringClient('usageRecord', {
      createFails: failure,
    });

    await expect(
      new PostgresUsageRepository(client).insert(record),
    ).rejects.toBe(failure);
  });
});
