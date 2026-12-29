import '@/contracts/date-time-format';
import {
  END_USER_ID_MAX_LENGTH,
  END_USER_ID_PATTERN,
} from '@/common/security/end-user-id';
import { ResponseMetaSchema } from '@/contracts/response-meta';
import { type Static, Type } from '@sinclair/typebox';

export const END_USER_ERASURE_REFERENCE_MAX_LENGTH = 500;

export const EndUserErasureWorkflowStatusSchema = Type.Union([
  Type.Literal('in_progress'),
  Type.Literal('action_required'),
  Type.Literal('completed'),
  Type.Literal('abandoned'),
]);

export const EndUserErasureEnvironmentSchema = Type.Union([
  Type.Literal('production'),
  Type.Literal('sandbox'),
  Type.Literal('control_plane'),
]);

export const EndUserErasureStepStatusSchema = Type.Union([
  Type.Literal('pending'),
  Type.Literal('running'),
  Type.Literal('completed'),
  Type.Literal('unresolved'),
  Type.Literal('action_required'),
  Type.Literal('held'),
]);

export const StartEndUserErasureRequestSchema = Type.Object(
  {
    end_user_id: Type.String({
      minLength: 1,
      maxLength: END_USER_ID_MAX_LENGTH,
      pattern: END_USER_ID_PATTERN,
      description:
        'Case-sensitive End-User ID (1–256 visible ASCII characters with no spaces). Sent in the request body only and never returned in responses, logs, errors, or Organization audit events.',
    }),
    reference: Type.String({
      minLength: 1,
      maxLength: END_USER_ERASURE_REFERENCE_MAX_LENGTH,
      pattern: '^[^\\u0000-\\u001f\\u007f]+$',
      description:
        'Customer or support reference for this erasure request (trimmed, 1–500 characters, no control characters). Stored with the workflow and never returned on status reads.',
    }),
    acknowledge_permanent_deletion: Type.Literal(true, {
      description:
        'Must be true to confirm that deleting the End-User data is permanent.',
    }),
  },
  { additionalProperties: false },
);

export const StartEndUserErasureResponseSchema = Type.Object(
  {
    data: Type.Object(
      {
        operation_id: Type.String({ pattern: '^eue_[0-9A-HJKMNP-TV-Z]{26}$' }),
        status: EndUserErasureWorkflowStatusSchema,
        created: Type.Boolean(),
        created_at: Type.String({ format: 'date-time' }),
      },
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export const EndUserErasureStepSchema = Type.Object(
  {
    environment: EndUserErasureEnvironmentSchema,
    step: Type.String({ minLength: 1 }),
    status: EndUserErasureStepStatusSchema,
    updated_at: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);

export const GetEndUserErasureResponseSchema = Type.Object(
  {
    data: Type.Object(
      {
        operation_id: Type.String({ pattern: '^eue_[0-9A-HJKMNP-TV-Z]{26}$' }),
        status: EndUserErasureWorkflowStatusSchema,
        created_at: Type.String({ format: 'date-time' }),
        updated_at: Type.String({ format: 'date-time' }),
        completed_at: Type.Union([
          Type.String({ format: 'date-time' }),
          Type.Null(),
        ]),
        steps: Type.Array(EndUserErasureStepSchema),
      },
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export type StartEndUserErasureResponse = Static<
  typeof StartEndUserErasureResponseSchema
>;
export type GetEndUserErasureResponse = Static<
  typeof GetEndUserErasureResponseSchema
>;
