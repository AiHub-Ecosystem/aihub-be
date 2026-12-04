import { Type } from '@sinclair/typebox';

// Payload fields are pinned by the signed Resend Sandbox captures in test/fixtures/resend.
export const ResendWebhookEnvelopeSchema = Type.Object(
  {
    type: Type.String({ minLength: 1, maxLength: 128 }),
    created_at: Type.Optional(Type.String()),
    data: Type.Optional(
      Type.Object(
        {
          email_id: Type.Optional(
            Type.String({ minLength: 1, maxLength: 256 }),
          ),
          to: Type.Optional(Type.Unknown()),
          bounce: Type.Optional(
            Type.Object(
              {
                type: Type.Optional(
                  Type.String({ minLength: 1, maxLength: 128 }),
                ),
              },
              { additionalProperties: true },
            ),
          ),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);
