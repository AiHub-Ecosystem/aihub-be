import { Logger } from '@nestjs/common';

import type {
  IdempotencyStorageLoggerPort,
  UnstoredResultReason,
} from '@/modules/idempotency/application/idempotency-storage-logger.port';

export class NestIdempotencyStorageLogger
  implements IdempotencyStorageLoggerPort
{
  private readonly logger = new Logger(NestIdempotencyStorageLogger.name);

  unstoredResult(input: {
    readonly reason: UnstoredResultReason;
    readonly requestId: string;
    readonly operation: string;
  }): void {
    this.logger.error({
      event: 'idempotency_result_unstored',
      reason: input.reason,
      request_id: input.requestId,
      operation: input.operation,
    });
  }
}
