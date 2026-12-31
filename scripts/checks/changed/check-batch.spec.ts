import { existsSync, readFileSync } from 'node:fs';

// Reached through require because the module under test is plain CommonJS run by
// node, the same shape `scripts/ci/image/host-job-image-check.spec.ts` uses.
const {
  BATCHED_GATES,
  VERIFY_GATES,
  BYTES_PER_CHILD,
  MAX_CONCURRENCY,
  concurrencyFor,
  runBatch,
} = require('./check-batch.cjs') as {
  BATCHED_GATES: string[];
  VERIFY_GATES: string[];
  BYTES_PER_CHILD: number;
  MAX_CONCURRENCY: number;
  concurrencyFor: (input: { freeBytes?: number; heavy?: boolean }) => number;
  runBatch: (input: {
    gates?: string[];
    heavy?: boolean;
    freeBytes?: number;
    run?: (gate: string) => Promise<{ code: number; output: string }>;
    log?: (...args: string[]) => void;
    error?: (...args: string[]) => void;
  }) => Promise<{
    exitCode: number;
    concurrency: number;
    peakInFlight: number;
    failed: string[];
  }>;
};

/** A fake runner that returns chosen exit codes without depending on time. */
function fakeRun(
  behavior: Record<string, { delay: number; code: number; output?: string }>,
) {
  return async (gate: string) => {
    const { code, output = `${gate} body\n` } = behavior[gate]!;
    return { code, output };
  };
}

function collect() {
  const out: string[] = [];
  return {
    lines: out,
    log: (line: string) => void out.push(line),
    error: (line: string) => void out.push(line),
  };
}

describe('check batch', () => {
  it('derives its concurrency from free memory and stays inside its ceiling', () => {
    expect(concurrencyFor({ freeBytes: Number.NaN })).toBe(1);
    expect(concurrencyFor({ freeBytes: 0 })).toBe(1);
    expect(concurrencyFor({ freeBytes: BYTES_PER_CHILD })).toBe(1);
    expect(concurrencyFor({ freeBytes: BYTES_PER_CHILD * 3 })).toBe(1);
    expect(concurrencyFor({ freeBytes: BYTES_PER_CHILD * 4 })).toBe(2);
    expect(concurrencyFor({ freeBytes: 64 * 1024 ** 3 })).toBe(MAX_CONCURRENCY);
  });

  it('never runs a child it has no memory for', async () => {
    const sink = collect();
    const outcome = await runBatch({
      gates: ['a', 'b', 'c', 'd'],
      freeBytes: BYTES_PER_CHILD,
      run: fakeRun({
        a: { delay: 1, code: 0 },
        b: { delay: 1, code: 0 },
        c: { delay: 1, code: 0 },
        d: { delay: 1, code: 0 },
      }),
      ...sink,
    });
    expect(outcome.concurrency).toBe(1);
    expect(outcome.peakInFlight).toBe(1);
  });

  it('holds the ceiling even when every gate finishes instantly', async () => {
    const outcome = await runBatch({
      gates: ['a', 'b', 'c', 'd', 'e', 'f'],
      freeBytes: BYTES_PER_CHILD * 5,
      run: fakeRun(
        Object.fromEntries(
          ['a', 'b', 'c', 'd', 'e', 'f'].map((g) => [g, { delay: 0, code: 0 }]),
        ),
      ),
      log: () => undefined,
      error: () => undefined,
    });
    expect(outcome.peakInFlight).toBeLessThanOrEqual(3);
    expect(outcome.exitCode).toBe(0);
  });

  it('does not overlap the architecture check with light gates', async () => {
    const active = new Set<string>();
    const overlaps: string[] = [];
    const outcome = await runBatch({
      gates: ['format:check', 'arch-check', 'check:imports'],
      freeBytes: BYTES_PER_CHILD * 5,
      run: async (gate) => {
        active.add(gate);
        await Promise.resolve();
        if (active.has('arch-check') && active.size > 1) overlaps.push(gate);
        active.delete(gate);
        return { code: 0, output: '' };
      },
      ...collect(),
    });
    expect(overlaps).toEqual([]);
    expect(outcome.peakInFlight).toBe(2);
  });

  it('runs heavy gates two at a time only when memory holds both', () => {
    const heavy = true;
    expect(concurrencyFor({ freeBytes: BYTES_PER_CHILD * 5, heavy })).toBe(1);
    expect(concurrencyFor({ freeBytes: BYTES_PER_CHILD * 6, heavy })).toBe(2);
    expect(concurrencyFor({ freeBytes: 64 * 1024 ** 3, heavy })).toBe(2);
  });

  it('starts heavy gates in order and none after a failure', async () => {
    const started: string[] = [];
    const outcome = await runBatch({
      gates: ['type-check', 'lint', 'arch-check', 'knip'],
      heavy: true,
      freeBytes: BYTES_PER_CHILD,
      run: async (gate) => {
        started.push(gate);
        return Promise.resolve({ code: gate === 'lint' ? 1 : 0, output: '' });
      },
      ...collect(),
    });
    expect(started).toEqual(['type-check', 'lint']);
    expect(outcome.failed).toEqual(['lint']);
    expect(outcome.exitCode).toBe(1);
  });

  it('overlaps the architecture check inside a heavy batch', async () => {
    const outcome = await runBatch({
      gates: ['arch-check', 'knip', 'lint'],
      heavy: true,
      freeBytes: BYTES_PER_CHILD * 6,
      run: async () => Promise.resolve({ code: 0, output: '' }),
      ...collect(),
    });
    expect(outcome.peakInFlight).toBe(2);
    expect(outcome.failed).toEqual([]);
  });

  it('prints gates in declared order when they complete in another order', async () => {
    const sink = collect();
    const release = new Map<string, () => void>();
    const started = new Map<string, Promise<void>>();
    const markStarted = new Map<string, () => void>();
    const completionOrder: string[] = [];
    for (const gate of ['slow', 'middle', 'fast']) {
      started.set(
        gate,
        new Promise<void>((resolve) => markStarted.set(gate, resolve)),
      );
    }
    const batch = runBatch({
      gates: ['slow', 'middle', 'fast'],
      freeBytes: BYTES_PER_CHILD * 5,
      run: async (gate) =>
        new Promise((resolve) => {
          markStarted.get(gate)?.();
          release.set(gate, () => {
            completionOrder.push(gate);
            resolve({ code: 0, output: `${gate} body\n` });
          });
        }),
      ...sink,
    });
    await Promise.all(started.values());
    release.get('fast')?.();
    await Promise.resolve();
    release.get('middle')?.();
    await Promise.resolve();
    release.get('slow')?.();
    await batch;

    expect(completionOrder).toEqual(['fast', 'middle', 'slow']);
    expect(sink.lines.slice(0, 3)).toEqual([
      'check:batch: slow ok',
      'check:batch: middle ok',
      'check:batch: fast ok',
    ]);
  });

  it('marks the first gate that failed in declared order, not the first to finish', async () => {
    const sink = collect();
    const results = new Map<
      string,
      (result: { code: number; output: string }) => void
    >();
    const started = new Map<string, Promise<void>>();
    const markStarted = new Map<string, () => void>();
    for (const gate of ['early-fail', 'late-fail', 'passing']) {
      started.set(
        gate,
        new Promise<void>((resolve) => markStarted.set(gate, resolve)),
      );
    }
    const outcome = runBatch({
      gates: ['early-fail', 'late-fail', 'passing'],
      freeBytes: BYTES_PER_CHILD * 5,
      run: async (gate) =>
        new Promise((resolve) => {
          markStarted.get(gate)?.();
          results.set(gate, resolve);
        }),
      ...sink,
    });

    await Promise.all(started.values());
    results.get('late-fail')?.({ code: 1, output: 'other output\n' });
    await Promise.resolve();
    results.get('passing')?.({ code: 0, output: 'passing body\n' });
    await Promise.resolve();
    results.get('early-fail')?.({
      code: 1,
      output: 'the real gate output\n',
    });
    const settled = await outcome;

    expect(settled.exitCode).toBe(1);
    expect(settled.failed).toEqual(['early-fail', 'late-fail']);
    // verify:summary scans back from the failure line to the last `$ ` line, so exactly
    // one marker may exist and it must name the gate, not this batch.
    const markers = sink.lines.filter((line) => line.startsWith('$ '));
    expect(markers).toEqual(['$ bun run early-fail']);
    expect(sink.lines).toContain('the real gate output');
    expect(sink.lines).toContain('check:batch: also failed late-fail');
  });

  it('reports success compactly and exits zero when nothing failed', async () => {
    const sink = collect();
    const outcome = await runBatch({
      gates: BATCHED_GATES.slice(0, 2),
      freeBytes: BYTES_PER_CHILD * 3,
      run: fakeRun(
        Object.fromEntries(
          BATCHED_GATES.slice(0, 2).map((g) => [g, { delay: 0, code: 0 }]),
        ),
      ),
      ...sink,
    });
    expect(outcome.failed).toEqual([]);
    expect(outcome.exitCode).toBe(0);
    expect(sink.lines.at(-1)).toContain('gates passed');
  });

  it('refuses a name that is not a gate before any process is spawned', async () => {
    // The default runner is used on purpose: the guard has to hold in the path
    // that reaches the shell. `refused` in the output is the proof nothing ran.
    const sink = collect();
    const outcome = await runBatch({
      gates: ['a; echo spawned'],
      freeBytes: BYTES_PER_CHILD * 3,
      ...sink,
    });
    expect(outcome.failed).toEqual(['a; echo spawned']);
    expect(sink.lines).toContain('a; echo spawned: refused, not a gate name');
  });

  it('keeps every declared gate a real package script', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: { verify: string } & Record<string, string>;
    };
    expect(BATCHED_GATES.length).toBeGreaterThan(0);
    for (const gate of BATCHED_GATES) {
      expect(scripts[gate]).toBeTruthy();
    }
    expect(scripts['check:batch']).toContain('check-batch.cjs');
    expect(VERIFY_GATES).toEqual(
      expect.arrayContaining([
        'format:check',
        'arch-check',
        'check:app-errors',
        'check:nginx-headers',
        'check:folder-entries',
      ]),
    );
    // Compare tokens, not substrings: `bun run check:imports:dist` still in verify
    // would otherwise read as if the `check:imports` member ran twice.
    const verifyGates = [
      ...scripts.verify.matchAll(/\bbun run\s+([\w:-]+)/g),
    ].map((match) => match[1]);
    expect(verifyGates).toContain('check:batch');
    for (const gate of BATCHED_GATES) {
      expect(verifyGates).not.toContain(gate);
    }
  });

  it('prepares Prisma once before verify gates that do not regenerate it', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['verify']!.match(/generate:prisma-contract/g)).toHaveLength(
      1,
    );
    for (const gate of [
      'knip:verify',
      'lint:verify',
      'type-check:verify',
      'test:verify',
      'build:verify',
    ]) {
      expect(scripts[gate]).not.toContain('generate-prisma-client');
    }
  });

  it('keeps every explicit script file argument in package.json a real file on disk', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    const missing: { script: string; file: string }[] = [];
    for (const [name, command] of Object.entries(scripts)) {
      const matches = command.matchAll(
        /(?:^|\s)(scripts\/[^\s]+|test\/[^\s]+|ops\/[^\s]+)/g,
      );
      for (const m of matches) {
        const file = m[1]!.replace(/['"]/g, '');
        if (!existsSync(file)) {
          missing.push({ script: name, file });
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
