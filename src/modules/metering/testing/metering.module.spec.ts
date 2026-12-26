import type { Provider } from '@nestjs/common';

import { MeteringModule } from '@/modules/metering/metering.module';
import { METERING_FINALIZER } from '@/modules/metering/public/metering-finalizer';
import { QUOTA_COUNTER } from '@/modules/metering/public/quota-counter';
import { RedisQuotaCounter } from '@/modules/metering/quota/infrastructure/redis-quota-counter';

function providers(): readonly Provider[] {
  const metadata: unknown = Reflect.getMetadata('providers', MeteringModule);
  if (!Array.isArray(metadata)) {
    throw new Error('Metering providers metadata is not an array');
  }
  return metadata.filter(
    (value: unknown): value is Provider =>
      value !== null &&
      typeof value === 'object' &&
      'provide' in value &&
      ('useValue' in value ||
        'useClass' in value ||
        'useFactory' in value ||
        'useExisting' in value),
  );
}

function providerFor(token: unknown): Provider {
  const found = providers().find(
    (candidate) => 'provide' in candidate && candidate.provide === token,
  );
  if (found === undefined) throw new Error('Metering provider missing');
  return found;
}

describe('MeteringModule quota counter binding (#2471)', () => {
  it('injects the quota counter into the finalizer factory', () => {
    const finalizer = providerFor(METERING_FINALIZER);
    if (!('useFactory' in finalizer) || !('inject' in finalizer)) {
      throw new Error('finalizer is not a factory provider');
    }
    expect(finalizer.inject).toContain(QUOTA_COUNTER);
  });

  it('binds the quota counter to the Redis implementation', () => {
    const counter = providerFor(QUOTA_COUNTER);
    expect('useValue' in counter).toBe(false);
    if (!('useFactory' in counter)) {
      throw new Error('quota counter is not a factory provider');
    }
    const factory = counter.useFactory as (
      client: unknown,
      seeder: unknown,
    ) => unknown;
    const client = {
      eval: async () => 0,
      get: async () => null,
      quit: async () => 'OK',
    };
    // QUOTA_COUNTER factory signature: (client, seeder).
    expect(factory(client, undefined)).toBeInstanceOf(RedisQuotaCounter);
  });
});
