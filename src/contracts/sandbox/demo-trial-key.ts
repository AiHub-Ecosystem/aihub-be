import { type Static, Type } from '@sinclair/typebox';

export const SandboxTrialRequestSchema = Type.Object(
  {},
  { additionalProperties: false },
);

export const SandboxTrialResponseSchema = Type.Object(
  {
    api_key: Type.String({ pattern: '^aihub_sandbox_[0-9A-Za-z]{43}$' }),
    user_id: Type.String({ format: 'uuid' }),
    expires_at: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);

export type SandboxTrialResponse = Static<typeof SandboxTrialResponseSchema>;
