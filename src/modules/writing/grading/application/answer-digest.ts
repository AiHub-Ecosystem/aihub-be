import { createHash } from 'node:crypto';

/** The exact UTF-8 bytes of an answer, hashed: the one answer digest. */
export function answerSha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
