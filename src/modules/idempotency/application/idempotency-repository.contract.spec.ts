import { idempotencyRepositoryContract } from '@/modules/idempotency/testing/idempotency.contract';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';

let current: InMemoryIdempotencyRepository;

idempotencyRepositoryContract(
  () => {
    current = new InMemoryIdempotencyRepository();
    return current;
  },
  async () => {},
  async (key) => current.endUserIdOf(key),
);
