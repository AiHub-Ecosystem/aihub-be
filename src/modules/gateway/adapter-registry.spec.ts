import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import { task2GradeAdapter } from '@/downstream/writing/task2-grade.adapter';

import { PRODUCTION_ADAPTERS } from './gateway.module';

describe('production dispatch adapter registry (#2047)', () => {
  it('registers exactly one adapter for every catalog operation', () => {
    // The registry is a mapped type, so a missing or extra operation is a
    // compile error; this restates the runtime invariant for a reader.
    const registered = Object.keys(PRODUCTION_ADAPTERS).sort();
    const catalogued = (Object.keys(OPERATION_CATALOG) as OperationId[]).sort();
    expect(registered).toEqual(catalogued);
  });

  it('keys each adapter by the operation it declares', () => {
    const mismatched = Object.entries(PRODUCTION_ADAPTERS).filter(
      ([operation, adapter]) => adapter.operation !== operation,
    );
    expect(mismatched).toEqual([]);
  });

  it('checks a declared operation against its contract entry', () => {
    // Compile-time (#2260): an adapter cannot satisfy another operation's
    // contract entry; `bun run type-check` reports the assignment below as
    // an unused `@ts-expect-error` if that correlation is lost.
    // @ts-expect-error task2 adapter does not satisfy the task1 contract entry
    const mismatched: DownstreamAdapterFor<'writing.task1.grade'> =
      task2GradeAdapter;
    expect(mismatched.operation).toBe('writing.task2.grade');
  });
});
