import { type Static, Type } from '@sinclair/typebox';

import { PasswordSchema } from './local-auth';

const RecoveryCodesVersionSchema = Type.String({ pattern: '^[a-f0-9]{64}$' });

export const ReadMfaStatusResponseSchema = Type.Object(
  {
    data: Type.Union([
      Type.Object(
        {
          enabled: Type.Literal(false),
          recovery_codes_remaining: Type.Literal(0),
        },
        { additionalProperties: false },
      ),
      Type.Object(
        {
          enabled: Type.Literal(true),
          recovery_codes_remaining: Type.Integer({ minimum: 0, maximum: 8 }),
          recovery_codes_version: RecoveryCodesVersionSchema,
        },
        { additionalProperties: false },
      ),
    ]),
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type ReadMfaStatusResponse = Static<typeof ReadMfaStatusResponseSchema>;

export const RegenerateRecoveryCodesRequestSchema = Type.Object(
  {
    password: PasswordSchema,
    code: Type.String({ pattern: '^\\d{6}$' }),
    recovery_codes_version: RecoveryCodesVersionSchema,
  },
  { additionalProperties: false },
);

export const BeginMfaEnrollmentRequestSchema = Type.Object(
  { password: PasswordSchema },
  { additionalProperties: false },
);
export const ConfirmMfaEnrollmentRequestSchema = Type.Object(
  { code: Type.String({ pattern: '^\\d{6}$' }) },
  { additionalProperties: false },
);
export const RemoveMfaFactorRequestSchema = Type.Union([
  Type.Object({ password: PasswordSchema }, { additionalProperties: false }),
  Type.Object(
    { code: Type.String({ pattern: '^\\d{6}$' }) },
    { additionalProperties: false },
  ),
]);
export const BeginMfaEnrollmentResponseSchema = Type.Object(
  {
    data: Type.Object(
      {
        secret: Type.String({ minLength: 32, maxLength: 32 }),
        otpauth_uri: Type.String({ minLength: 1, maxLength: 512 }),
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
export type BeginMfaEnrollmentResponse = Static<
  typeof BeginMfaEnrollmentResponseSchema
>;

export const ConfirmMfaEnrollmentResponseSchema = Type.Object(
  {
    data: Type.Object(
      {
        recovery_codes: Type.Array(
          Type.String({ pattern: '^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$' }),
          { minItems: 8, maxItems: 8 },
        ),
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
export type ConfirmMfaEnrollmentResponse = Static<
  typeof ConfirmMfaEnrollmentResponseSchema
>;
