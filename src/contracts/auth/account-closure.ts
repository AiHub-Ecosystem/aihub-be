import { Type } from '@sinclair/typebox';

import { OrganizationIdSchema } from '@/contracts/organization/organization-id';
import { CurrentPasswordSchema, MfaCodeSchema } from './local-auth';

export const CloseOwnAccountRequestSchema = Type.Object(
  {
    current_password: CurrentPasswordSchema,
    mfa_code: Type.Optional(MfaCodeSchema),
  },
  { additionalProperties: false },
);

export const AccountClosureSoleOwnerErrorSchema = Type.Object(
  {
    error: Type.Object({
      code: Type.Literal('AUTH_ACCOUNT_CLOSURE_SOLE_OWNER'),
      message: Type.String(),
      request_id: Type.String(),
      retryable: Type.Literal(false),
      details: Type.Object({
        organizations: Type.Array(
          Type.Object({
            id: OrganizationIdSchema,
            name: Type.String(),
          }),
          { minItems: 1 },
        ),
      }),
    }),
  },
  { additionalProperties: false },
);
