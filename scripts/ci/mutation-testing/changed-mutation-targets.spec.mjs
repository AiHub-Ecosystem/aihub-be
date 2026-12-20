import assert from 'node:assert/strict';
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
