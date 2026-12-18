import { type Static, Type } from '@sinclair/typebox';

import { NextCursorSchema } from '@/contracts/response-meta';
import { PracticeAttemptResponseDataSchema } from '@/contracts/writing/v2/exercises';

/**
 * Query for GET .../practice-exercises/{exercise_id}/attempts (#2415,
 * ADR-0254 decision 21). `limit` is parsed as a string and bounded to 1-200
 * with a default of 20 by the route handler.
 */
export const PracticeAttemptListQuerySchema = Type.Object(
  {
    limit: Type.Optional(Type.String()),
    cursor: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const PracticeAttemptListResponseEnvelopeSchema = Type.Object(
  {
    data: Type.Object(
      {
        attempts: Type.Array(PracticeAttemptResponseDataSchema),
        next_cursor: NextCursorSchema,
      },
      { additionalProperties: false },
    ),
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type PracticeAttemptListResponseEnvelope = Static<
  typeof PracticeAttemptListResponseEnvelopeSchema
>;
