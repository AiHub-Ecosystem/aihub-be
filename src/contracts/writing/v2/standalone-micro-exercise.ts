import { type Static, Type } from '@sinclair/typebox';

import { MicroExerciseResponseSchema } from './exercises';

export const RetainedStandaloneMicroExerciseResponseSchema = Type.Union(
  MicroExerciseResponseSchema.anyOf.map((variant) =>
    Type.Object(
      {
        ...variant.properties,
        meta: Type.Object(
          {
            ...variant.properties.meta.properties,
            exercise_id: Type.String({
              pattern:
                '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  ),
);

export type RetainedStandaloneMicroExerciseResponse = Static<
  typeof RetainedStandaloneMicroExerciseResponseSchema
>;

export const StandaloneMicroExerciseResponseEnvelopeSchema = Type.Object(
  {
    data: RetainedStandaloneMicroExerciseResponseSchema,
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type StandaloneMicroExerciseResponseEnvelope = Static<
  typeof StandaloneMicroExerciseResponseEnvelopeSchema
>;
