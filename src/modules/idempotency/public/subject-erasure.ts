import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

export interface IdempotencySubjectErasurePort {
  /** Rows still `pending` for the subject in this database. */
  countPending(subject: ErasureSubject): Promise<number>;
  /** Deletes at most `limit` subject rows; returns how many went. */
  eraseBatch(subject: ErasureSubject, limit: number): Promise<number>;
}
