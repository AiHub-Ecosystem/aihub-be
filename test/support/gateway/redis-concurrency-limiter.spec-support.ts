import type { RedisConcurrencyClient } from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';

// What ioredis rejects with when the socket is not writable and the offline
// queue is off: the command never reached Redis, so no lease can exist.
export const COMMAND_NOT_SENT =
  "Stream isn't writeable and enableOfflineQueue options is false";

export class FakeRedis implements RedisConcurrencyClient {
  readonly evaluations: Array<{
    readonly script: string;
    readonly numberOfKeys: number;
    readonly args: readonly (string | number)[];
  }> = [];
  readonly removals: Array<{ readonly key: string; readonly member: string }> =
    [];
  nextEvaluation = 1;

  eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (!script.includes('ZADD')) {
      const member = String(args[numberOfKeys]);
      return Promise.all(
        args
          .slice(0, numberOfKeys - 1)
          .map((key) => this.zrem(String(key), member)),
      ).then(() => 1);
    }
    this.evaluations.push({ script, numberOfKeys, args });
    return Promise.resolve(this.nextEvaluation);
  }

  zrem(key: string, member: string): Promise<number> {
    this.removals.push({ key, member });
    return Promise.resolve(1);
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

export class FailingRedis implements RedisConcurrencyClient {
  eval(): Promise<number> {
    return Promise.reject(new Error('redis down'));
  }

  zrem(): Promise<number> {
    return Promise.reject(new Error('redis down'));
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

export { FakeLogger } from '../redis/fake-logger.spec-support';
