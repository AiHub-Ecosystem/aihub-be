import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

export const END_USER_ERASURE_FENCE = Symbol('END_USER_ERASURE_FENCE');

/** Admission fence: a non-terminal workflow keeps its subject out (#2259 D2). */
export interface EndUserErasureFencePort {
  isFenced(subject: ErasureSubject): Promise<boolean>;
}
