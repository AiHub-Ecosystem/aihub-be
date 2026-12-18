import type { TestingModuleBuilder } from '@nestjs/testing';

import { END_USER_ERASURE_FENCE } from '@/modules/privacy/application/end-user-erasure-fence.port';

/** Keeps an HTTP harness focused on its route while the real fence is absent. */
export function overrideOpenEndUserErasureFence(
  builder: TestingModuleBuilder,
): TestingModuleBuilder {
  return builder
    .overrideProvider(END_USER_ERASURE_FENCE)
    .useValue({ isFenced: async () => false });
}
