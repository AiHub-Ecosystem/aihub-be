import { driftStatements, runDiffProcess } from './prisma-drift.cjs';

describe('prisma drift verdict', () => {
  it('reports no drift when strict contract verification matches', () => {
    const output = JSON.stringify({
      result: { outcome: 'match', unclaimed: [] },
      diagnostics: [],
    });

    expect(driftStatements(output)).toEqual([]);
  });

  it('reports unclaimed schema elements and Prisma findings', () => {
    const output = JSON.stringify({
      result: {
        outcome: 'schema-drift',
        unclaimed: ['unexpected_table'],
      },
      diagnostics: [
        {
          code: 'CONTRACT.SCHEMA_VERIFICATION_FAILED',
          summary: 'Database schema has 1 unclaimed element',
        },
      ],
    });

    expect(driftStatements(output)).toEqual([
      'Unclaimed database element: unexpected_table',
      'CONTRACT.SCHEMA_VERIFICATION_FAILED: Database schema has 1 unclaimed element',
    ]);
  });

  it('names the Prisma phase when its child process times out', () => {
    expect(() =>
      runDiffProcess({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 5000)'],
        timeoutMs: 100,
        phase: 'Prisma contract verification',
      }),
    ).toThrow('Prisma contract verification timed out after 100ms');
  });

  it('returns completed Prisma findings on exit code 4', () => {
    const output = JSON.stringify({
      result: { outcome: 'schema-drift' },
      diagnostics: [],
    });

    expect(
      runDiffProcess({
        command: process.execPath,
        args: [
          '-e',
          `process.stdout.write(${JSON.stringify(output)}); process.exit(4)`,
        ],
        timeoutMs: 5_000,
        phase: 'Prisma contract verification',
      }),
    ).toBe(output);
  });

  it('redacts database URLs from Prisma child errors', () => {
    let errorMessage = '';
    try {
      runDiffProcess({
        command: process.execPath,
        args: [
          '-e',
          "console.error('postgres://test-user:secret@localhost:5432/aihub'); process.exit(1)",
        ],
        timeoutMs: 5_000,
        phase: 'Prisma contract verification',
      });
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    expect(errorMessage).toContain('<redacted database URL>');
    expect(errorMessage).not.toContain('secret');
  });
});
