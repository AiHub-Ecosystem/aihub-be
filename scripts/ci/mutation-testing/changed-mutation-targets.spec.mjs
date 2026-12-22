import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

import { changedMutationTargets, main } from './changed-mutation-targets.mjs';

const CANONICAL_JSON = 'src/common/serialization/canonical-json.ts';
const IDEMPOTENCY =
  'src/modules/idempotency/application/idempotency-fingerprint.ts';

await test('changed targets are the declared targets that changed and still exist', () => {
  assert.deepEqual(
    changedMutationTargets(
      [
        'README.md',
        'src\\common\\serialization\\canonical-json.ts',
        `${CANONICAL_JSON}.spec.ts`,
        'src/common/serialization/gone.ts',
      ],
      [CANONICAL_JSON, IDEMPOTENCY],
    ),
    [CANONICAL_JSON],
  );
});

await test('a base and head are required', () => {
  assert.equal(main([]), 2);
});

await test('the PR mutation workflow passes all targets as one Stryker option', () => {
  const workflow = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8');
  assert.match(
    workflow,
    /run: bun run stryker run --mutate "\$\(paste -sd, temp\/mutation-targets\.txt\)"/,
  );
});
