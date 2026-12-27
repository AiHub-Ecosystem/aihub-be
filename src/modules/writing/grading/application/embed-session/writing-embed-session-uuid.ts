import { createHash } from 'node:crypto';

/**
 * Derives a deterministic practice-session UUID for the embed-sessions
 * new-exercise form (#2595). A random UUID in the pipeline input would change
 * the idempotency fingerprint, so a retry would answer 409 or create a second
 * exercise. This function derives the UUID from SHA-256 over a fixed label,
 * environment, Organization, End-User, Idempotency-Key and the validated
 * request inputs, formatted as a valid UUID that the existing session_id schema
 * accepts. A retry then reaches the same exercise, also after a crash before
 * completion. The Idempotency-Key is never logged.
 */
export function deriveEmbedSessionUuid(input: {
  readonly environment: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly idempotencyKey: string;
  readonly topic: string;
  readonly writingTask: 1 | 2;
  readonly criterion: string;
  readonly errorCode: string;
  readonly reference?: {
    readonly prompt: string;
    readonly questionType: string;
    readonly imageUrl?: string | null;
    readonly comments: readonly {
      readonly quote: string;
      readonly explanation: string;
    }[];
  };
}): string {
  const reference =
    input.reference === undefined
      ? null
      : {
          prompt: input.reference.prompt,
          questionType: input.reference.questionType,
          ...(input.reference.imageUrl === undefined
            ? {}
            : { imageUrl: input.reference.imageUrl }),
          comments: input.reference.comments.map((comment) => ({
            quote: comment.quote,
            explanation: comment.explanation,
          })),
        };
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        label: 'aihub-embed-session-uuid-v1',
        environment: input.environment,
        organizationId: input.organizationId,
        endUserId: input.endUserId,
        idempotencyKey: input.idempotencyKey,
        topic: input.topic,
        writingTask: input.writingTask,
        criterion: input.criterion,
        errorCode: input.errorCode,
        reference,
      }),
      'utf8',
    )
    .digest('hex');
  // Format as 8-4-4-4-12 UUID. The schema accepts any hex digits, not just
  // a valid RFC 4122 UUID, so the version and variant bits are not set.
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    digest.slice(12, 16),
    digest.slice(16, 20),
    digest.slice(20, 32),
  ].join('-');
}
