import { isUsableCount } from '@/common/counts/is-usable-count';
import { internalError } from '@/common/errors/app-error';
import type {
  QuotaCounterOverwritePort,
  QuotaCounterOverwriteRequest,
  QuotaCounterReadRequest,
} from '@/modules/metering/quota/application/quota-counter.port';
import { quotaKeyForMonth } from '@/modules/metering/quota/application/quota-key';
import type { RedisMeteringClient } from './redis-metering.client';
import { QUOTA_TTL_SECONDS } from './redis-quota-counter';

// Compare-and-set: the read and the write run as one script, so a counter
// incremented between them is never lowered. ARGV[1]=count, ARGV[2]=ttl.
// Returns 1 when written, 0 when a higher or equal value survived.
// The restore apply step reuses this exact script, not a second copy.
export const RAISE_ONLY_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current and tonumber(current) > tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

export type RedisQuotaReconciliationEvalClient = Pick<
  RedisMeteringClient,
  'eval' | 'get' | 'set' | 'quit'
>;

export class RedisQuotaReconciliationCounter
  implements QuotaCounterOverwritePort
{
  constructor(
    private readonly client: RedisQuotaReconciliationEvalClient | undefined,
  ) {}

  async read(request: QuotaCounterReadRequest): Promise<number> {
    return (await this.readNullable(request)) ?? 0;
  }

  /** A missing key stays `null`: the restore must not read it as zero. */
  async readNullable(request: QuotaCounterReadRequest): Promise<number | null> {
    if (this.client === undefined) {
      throw internalError('Redis quota counter is unavailable');
    }
    const value = await this.client.get(
      quotaKeyForMonth(request.organizationId, request.month),
    );
    if (value === null) return null;

    const count = Number(value);
    if (!/^(0|[1-9]\d*)$/.test(value) || !isUsableCount(count)) {
      throw internalError('Redis quota counter value is invalid');
    }
    return count;
  }

  async overwrite(request: QuotaCounterOverwriteRequest): Promise<void> {
    await this.write(request, false);
  }

  /**
   * The restore path (ADR-0265): raises a missing or lower counter and keeps a
   * higher surviving one, in one compare-and-set script so a concurrent
   * increment between read and write is never lowered. Returns the outcome.
   */
  async raiseOnly(
    request: QuotaCounterOverwriteRequest,
  ): Promise<'raised' | 'preserved'> {
    return (await this.write(request, true)) === 1 ? 'raised' : 'preserved';
  }

  private async write(
    request: QuotaCounterOverwriteRequest,
    raiseOnly: boolean,
  ): Promise<number> {
    if (this.client === undefined) {
      throw internalError('Redis quota counter is unavailable');
    }
    if (!isUsableCount(request.count)) {
      throw internalError('Redis quota counter value is invalid');
    }

    const key = quotaKeyForMonth(request.organizationId, request.month);
    if (!raiseOnly) {
      // The default nightly path keeps its exact overwrite, TTL included.
      const result = await this.client.set(
        key,
        String(request.count),
        'EX',
        QUOTA_TTL_SECONDS,
      );
      if (result !== 'OK') {
        throw internalError('Redis quota counter overwrite failed');
      }
      return 1;
    }
    const written = await this.client.eval(
      RAISE_ONLY_SCRIPT,
      1,
      key,
      String(request.count),
      String(QUOTA_TTL_SECONDS),
    );
    if (written !== 0 && written !== 1) {
      throw internalError('Redis quota counter overwrite failed');
    }
    return written;
  }

  async close(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }
}
