import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { check } from 'fast-check';

export async function assertWithReproducer(
  property: Parameters<typeof check>[0],
  seed: number,
  file: string,
): Promise<void> {
  const directory = resolve(process.cwd(), 'test/fuzz/failed-cases');
  const reproducer = join(directory, file);
  const saved = existsSync(reproducer)
    ? (JSON.parse(readFileSync(reproducer, 'utf8')) as {
        seed?: number;
        path?: string;
      })
    : undefined;
  // check() returns structured RunDetails instead of throwing: the seed,
  // counterexample path and counterexample written below are this run's
  // actuals, including when a saved seed is replayed (#2326). No
  // endOnFailure, so a fresh failure shrinks to its minimal counterexample.
  const details = await check(property, {
    seed: saved?.seed ?? seed,
    ...(saved?.path === undefined ? {} : { path: saved.path }),
    numRuns: 96,
  });
  if (!details.failed) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    reproducer,
    JSON.stringify(
      {
        seed: details.seed,
        path: details.counterexamplePath,
        counterexample: details.counterexample,
      },
      null,
      2,
    ),
  );
  throw new Error(`Fuzz failure; reproducer written to ${reproducer}`, {
    cause: details.errorInstance,
  });
}
