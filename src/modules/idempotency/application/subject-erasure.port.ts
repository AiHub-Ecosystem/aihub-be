import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

/** One Organization and End-User ID pair whose records are erased. */
export type { ErasureSubject };

export interface IdempotencySubjectErasurePort {
  /** Rows still `pending` for the subject in this database. */
  countPending(subject: ErasureSubject): Promise<number>;
  /** Deletes at most `limit` subject rows; returns how many went. */
  eraseBatch(subject: ErasureSubject, limit: number): Promise<number>;
}
