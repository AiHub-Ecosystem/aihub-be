import { Value } from '@sinclair/typebox/value';

import { OPERATION_CATALOG, isMeteredGetOperation } from './operation-catalog';
import { OPERATION_IDS } from './operation-id';

describe('operation catalog', () => {
  it('contains the active operations with unique public paths', () => {
    expect(Object.keys(OPERATION_CATALOG)).toEqual(OPERATION_IDS);

    const entries = Object.values(OPERATION_CATALOG);
    const paths = entries.map((operation) => operation.path);

    expect(new Set(paths).size).toBe(entries.length);
    expect(
      entries
        .filter((operation) => operation.method === 'GET')
        .every(
          (operation) =>
            operation.idempotency === 'none' &&
            operation.maxBodyBytes === 0 &&
            (operation.meteringMode === 'none' ||
              operation.meteringMode === 'model') &&
            operation.path.startsWith('/v2/'),
        ),
    ).toBe(true);
    expect(
      entries.every((operation) => operation.requiredScope.length > 0),
    ).toBe(true);
    expect(
      entries.every(
        (operation) =>
          operation.meteringMode === 'model' ||
          operation.meteringMode === 'none',
      ),
    ).toBe(true);
    // Quota participation follows meteringMode, so an unmetered entry must be
    // a read: a non-read 'none' operation would silently lose its quota.
    expect(
      entries
        .filter((operation) => operation.meteringMode === 'none')
        .every((operation) => operation.method === 'GET'),
    ).toBe(true);
    expect(
      entries
        .filter(isMeteredGetOperation)
        .every((operation) => !('pathParamsSchema' in operation)),
    ).toBe(true);
    expect(entries.every((operation) => operation.timeoutMs > 0)).toBe(true);
  });

  it('enables downstream 503 replay only for operations with an approved service contract', () => {
    expect(
      Object.entries(OPERATION_CATALOG)
        .filter(
          ([, operation]) =>
            'retryAfter503Safe' in operation && operation.retryAfter503Safe,
        )
        .map(([id]) => id),
    ).toEqual(['writing.v2.progress-insights.get']);
  });

  it('allows Speaking JSON grading to finish within the public proxy budget', () => {
    expect(OPERATION_CATALOG['speaking.grading-json'].timeoutMs).toBe(60_000);
  });

  it('allows the v2 Speaking provider timeouts from its current contract', () => {
    expect(OPERATION_CATALOG['speaking.v2.question-grading'].timeoutMs).toBe(
      300_000,
    );
    expect(OPERATION_CATALOG['speaking.v2.part-grading'].timeoutMs).toBe(
      120_000,
    );
    expect(OPERATION_CATALOG['speaking.v2.test-grading'].timeoutMs).toBe(
      120_000,
    );
  });

  // Every entry now holds a real schema, so `ResponseContract`'s `'unresolved'`
  // branch is statically unreachable here. The type checker proves it; a
  // runtime assertion would be dead code.
  it('validates a grading response against its catalogued response contract', () => {
    const responseContract =
      OPERATION_CATALOG['writing.task1.grade'].responseContract;

    expect(
      Value.Check(responseContract, {
        overall_band: 6.5,
        language: 'vi',
        criteria: [
          'task_achievement',
          'coherence_cohesion',
          'lexical_resource',
          'grammatical_range_accuracy',
        ].map((id) => ({
          id,
          name: id,
          band: 6,
          band_reason: 'clear',
          strengths: [],
          improvements: [],
        })),
        summary: 'summary',
        suggestions: [],
        next_steps: [],
        annotations: [],
      }),
    ).toBe(true);
  });
});
