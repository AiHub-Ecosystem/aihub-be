import type { UndeliveredResponseRecord } from '@/modules/metering/usage-recording/application/ports/undelivered-response-repository.port';
import { createFakePrismaMeteringClient } from '../../../../../../test/support/metering/metering.service.spec-support';
import { PostgresUndeliveredResponseRepository } from './postgres-undelivered-response.repository';

const record: UndeliveredResponseRecord = {
  requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
  organizationId: 'org_acme',
  operation: 'writing.task1.grade',
};

describe('PostgresUndeliveredResponseRepository', () => {
  it('inserts the record beside usage, keyed by request id', async () => {
    const { client, create } = createFakePrismaMeteringClient(
      'undeliveredResponse',
    );
    await new PostgresUndeliveredResponseRepository(client).insert(record);

    expect(create).toHaveBeenCalledWith({
      data: {
        requestId: record.requestId,
        organizationId: record.organizationId,
        operation: record.operation,
      },
    });
  });

  it('surfaces a request-id collision instead of overwriting the row', async () => {
    const collision = new Error('Unique constraint failed on request_id');
    const { client } = createFakePrismaMeteringClient('undeliveredResponse', {
      createFails: collision,
    });

    await expect(
      new PostgresUndeliveredResponseRepository(client).insert(record),
    ).rejects.toBe(collision);
  });
});
