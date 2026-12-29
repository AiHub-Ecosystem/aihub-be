import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { integer, property } from 'fast-check';

import { assertWithReproducer } from './assert-with-reproducer';

const directory = resolve(process.cwd(), 'test/fuzz/failed-cases');
const FIRST_FAILURE = 'assert-with-reproducer-first-failure.json';
const REPLAY = 'assert-with-reproducer-replay.json';
const PASSING = 'assert-with-reproducer-passing.json';
const ASYNC_FAILURE = 'assert-with-reproducer-async-failure.json';

type Artifact = { seed: number; path: string; counterexample: unknown[] };

function reproducerPath(file: string): string {
  return join(directory, file);
}

function readArtifact(file: string): Artifact {
  return JSON.parse(readFileSync(reproducerPath(file), 'utf8')) as Artifact;
}

// The minimal counterexample for `value < 10` is 10: reaching it proves the
// run shrank instead of stopping at the first failing draw.
const failing = property(
  integer({ min: 0, max: 1_000_000 }),
  (value) => value < 10,
);

describe('assertWithReproducer (#2326)', () => {
  afterAll(() => {
    for (const file of [FIRST_FAILURE, REPLAY, PASSING, ASYNC_FAILURE]) {
      rmSync(reproducerPath(file), { force: true });
    }
    try {
      rmSync(directory, { recursive: false });
    } catch {
      // Other failed cases remain; the directory is not this suite's to remove.
    }
  });

  it('shrinks a fresh failure and persists its actual seed, path and counterexample', async () => {
    rmSync(reproducerPath(FIRST_FAILURE), { force: true });

    let error: unknown;
    try {
      await assertWithReproducer(failing, 12345, FIRST_FAILURE);
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toBeInstanceOf(Error);
    const failure = error as Error & { cause?: unknown };
    expect(failure.message).toContain('Fuzz failure; reproducer written to');
    expect(failure.cause).toBeDefined();
    const artifact = readArtifact(FIRST_FAILURE);
    expect(artifact.seed).toBe(12345);
    expect(artifact.path).toEqual(expect.any(String));
    expect(artifact.path.length).toBeGreaterThan(0);
    expect(artifact.counterexample).toEqual([10]);
  });

  it('replays a saved seed and rewrites the artifact with the same actuals', async () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(reproducerPath(REPLAY), JSON.stringify({ seed: 4242 }));

    await expect(assertWithReproducer(failing, 999, REPLAY)).rejects.toThrow(
      /Fuzz failure/,
    );
    const firstRewrite = readArtifact(REPLAY);
    expect(firstRewrite.seed).toBe(4242);
    expect(firstRewrite.counterexample).toEqual([10]);

    await expect(assertWithReproducer(failing, 555, REPLAY)).rejects.toThrow(
      /Fuzz failure/,
    );
    expect(readArtifact(REPLAY)).toEqual(firstRewrite);
  });

  it('awaits an asynchronous predicate and preserves its failure cause', async () => {
    rmSync(reproducerPath(ASYNC_FAILURE), { force: true });
    const cause = new Error('asynchronous property failure');
    const asynchronous = property(integer(), async () => {
      await Promise.resolve();
      throw cause;
    });

    await expect(
      assertWithReproducer(asynchronous, 123, ASYNC_FAILURE),
    ).rejects.toMatchObject({ cause });
    expect(readArtifact(ASYNC_FAILURE)).toMatchObject({
      seed: 123,
      counterexample: [0],
    });
  });

  it('creates no artifact for a passing property', async () => {
    rmSync(reproducerPath(PASSING), { force: true });

    await assertWithReproducer(
      property(integer(), () => true),
      7,
      PASSING,
    );

    expect(existsSync(reproducerPath(PASSING))).toBe(false);
  });
});
