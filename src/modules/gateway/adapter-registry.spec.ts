import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import type {
  DownstreamAdapter,
  DownstreamAdapterFor,
} from '@/downstream/downstream-adapter';
import { task2GradeAdapter } from '@/downstream/writing/task2-grade.adapter';

import { PRODUCTION_ADAPTERS } from './gateway.module';

const catalogOperations = Object.keys(OPERATION_CATALOG) as OperationId[];

function assertOneAdapterPerOperation(
  adapters: readonly DownstreamAdapter<unknown, unknown>[],
): void {
  const counts = new Map<string, number>();
  for (const adapter of adapters) {
    counts.set(adapter.operation, (counts.get(adapter.operation) ?? 0) + 1);
  }
  for (const operation of catalogOperations) {
    const count = counts.get(operation) ?? 0;
    if (count !== 1) {
      throw new Error(`${operation}: expected 1 adapter, found ${count}`);
    }
  }
  for (const [operation, count] of counts) {
    if (!catalogOperations.includes(operation as OperationId)) {
      throw new Error(`${operation}: adapter has no catalog entry`);
    }
    if (count !== 1) {
      throw new Error(`${operation}: expected 1 adapter, found ${count}`);
    }
  }
}

describe('production dispatch adapter registry (#2047)', () => {
  it('registers exactly one adapter for every catalog operation', () => {
    expect(() =>
      assertOneAdapterPerOperation(PRODUCTION_ADAPTERS),
    ).not.toThrow();
  });

  it('names the operation when its adapter is missing', () => {
    const withoutFirst = PRODUCTION_ADAPTERS.slice(1);

    expect(() => assertOneAdapterPerOperation(withoutFirst)).toThrow(
      `${PRODUCTION_ADAPTERS[0]?.operation}: expected 1 adapter, found 0`,
    );
  });

  it('names the operation when its adapter is duplicated', () => {
    const [first] = PRODUCTION_ADAPTERS;
    if (first === undefined) throw new Error('production registry is empty');

    expect(() =>
      assertOneAdapterPerOperation([...PRODUCTION_ADAPTERS, first]),
    ).toThrow(`${first.operation}: expected 1 adapter, found 2`);
  });

  it('names an adapter whose operation has no catalog entry', () => {
    const [first] = PRODUCTION_ADAPTERS;
    if (first === undefined) throw new Error('production registry is empty');

    const unknown = {
      ...first,
      operation: 'writing.unknown.grade' as OperationId,
    };
    expect(() =>
      assertOneAdapterPerOperation([...PRODUCTION_ADAPTERS, unknown]),
    ).toThrow('writing.unknown.grade: adapter has no catalog entry');
  });

  it('checks a declared operation against its contract entry', () => {
    // Compile-time (#2260): an adapter cannot satisfy another operation's
    // contract entry; `bun run type-check` reports the assignment below as
    // an unused `@ts-expect-error` if that correlation is lost.
    // @ts-expect-error task2 adapter does not satisfy the task1 contract entry
    const mismatched: DownstreamAdapterFor<'writing.task1.grade'> =
      task2GradeAdapter;
    void mismatched;

    expect(
      PRODUCTION_ADAPTERS.every((adapter) =>
        Object.hasOwn(OPERATION_CATALOG, adapter.operation),
      ),
    ).toBe(true);
  });
});
