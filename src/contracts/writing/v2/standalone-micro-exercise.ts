import { type Static, type TSchema, Type } from '@sinclair/typebox';

import {
  type CreateMicroExerciseRequest,
  CreateMicroExerciseRequestSchema,
  MICRO_EXERCISE_TYPES,
  MicroExerciseResponseSchema,
  type MicroExerciseType,
} from './exercises';

export const CreateRetainedStandaloneMicroExerciseRequestSchema = Type.Object(
  {
    ...CreateMicroExerciseRequestSchema.properties,
    exercise_type: Type.Union(
      MICRO_EXERCISE_TYPES.map((type) => Type.Literal(type)),
    ),
  },
  { additionalProperties: false },
);

export type CreateRetainedStandaloneMicroExerciseRequest = Omit<
  CreateMicroExerciseRequest,
  'exercise_type'
> & { readonly exercise_type: MicroExerciseType };

const microExerciseWithId = <T extends TSchema>(exerciseId: T) =>
  Type.Union(
    MicroExerciseResponseSchema.anyOf.map((variant) =>
      Type.Object(
        {
          ...variant.properties,
          meta: Type.Object(
            {
              ...variant.properties.meta.properties,
              exercise_id: exerciseId,
            },
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
    ),
  );

const exerciseIdSchema = Type.String({
  pattern:
    '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
});

export const RetainedStandaloneMicroExerciseResponseSchema =
  microExerciseWithId(exerciseIdSchema);

export type RetainedStandaloneMicroExerciseResponse = Static<
  typeof RetainedStandaloneMicroExerciseResponseSchema
>;

// The application hook inserts this before sending or storing the response.
export const CreateRetainedStandaloneMicroExerciseResponseSchema =
  microExerciseWithId(Type.Optional(exerciseIdSchema));

export type CreateRetainedStandaloneMicroExerciseResponse = Static<
  typeof CreateRetainedStandaloneMicroExerciseResponseSchema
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
