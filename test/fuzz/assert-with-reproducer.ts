import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { assert } from 'fast-check';

export async function assertWithReproducer(
  property: Parameters<typeof assert>[0],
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
  await assert(property, {
    seed: saved?.seed ?? seed,
    ...(saved?.path === undefined ? {} : { path: saved.path }),
    numRuns: 96,
    // Replace the default reporter so failures retain our replay artifact.
    noDefaultPlugins: true,
    plugins: [
      () => ({
        onAllRunsComplete(details) {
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
        },
      }),
    ],
  });
}
