import { internalError } from '@/common/errors/app-error';
import type {
  OperatorRedisFailurePort,
  OperatorRedisFailureSeam,
} from '@/modules/identity/shared/application/operator-redis-failure.port';
import type { IdentityRepositoryClient } from './postgres-identity.client';

/** Fixed aggregate rows survive the one-shot operator process that writes them. */
export class PostgresOperatorRedisFailureRepository
  implements OperatorRedisFailurePort
{
  constructor(private readonly client: Pick<IdentityRepositoryClient, 'orm'>) {}

  async recordFailure(seam: OperatorRedisFailureSeam): Promise<void> {
    const updated = await this.client.orm.public.OperatorRedisFailure.where({
      seam,
    }).updateFirst((row, { fns }) => ({
      total: fns.raw`${row.total} + 1`.returns('pg/int8@1'),
    }));
    if (updated === null)
      throw internalError('Operator Redis failure counter is missing');
  }
}
