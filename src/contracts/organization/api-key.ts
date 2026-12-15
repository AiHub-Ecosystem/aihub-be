import { type Static, Type } from '@sinclair/typebox';

import '@/contracts/date-time-format';
import {
  NextCursorSchema,
  ResponseMetaSchema,
} from '@/contracts/response-meta';

/**
 * The lifecycle the API publishes, which is wider than the durable column:
 * `expired` is derived from the key's expiry moment rather than stored. A
 * creation response never carries it, because a requested expiry must be in
 * the future.
 */
const ApiKeyStatusSchema = Type.Union([
  Type.Literal('active'),
  Type.Literal('expired'),
  Type.Literal('revoked'),
]);

/** Public key creation only issues prefixes for Sandbox and Production. */
const NewCustomerKeyEnvironmentSchema = Type.Union([
  Type.Literal('production'),
  Type.Literal('sandbox'),
]);

export const CreateOrganizationApiKeyRequestSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 100 }),
    scopes: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    // Required since #447: the environment a credential is bound to is part of
    // its authority, so the caller states it instead of receiving a default.
    allowed_environments: Type.Array(NewCustomerKeyEnvironmentSchema, {
      minItems: 1,
    }),
    expires_at: Type.Optional(Type.String({ format: 'date-time' })),
  },
  { additionalProperties: false },
);

export type CreateOrganizationApiKeyRequest = Static<
  typeof CreateOrganizationApiKeyRequestSchema
>;

/**
 * The safe metadata view of an organization API key. Listing reuses this shape,
 * so the two endpoints cannot describe the same key differently.
 */
export const OrganizationApiKeySchema = Type.Object(
  {
    id: Type.String({ pattern: '^ak_[0-9A-HJKMNP-TV-Z]{26}$' }),
    name: Type.String({ minLength: 1 }),
    key_prefix: Type.String({ minLength: 1 }),
    scopes: Type.Array(Type.String({ minLength: 1 })),
    allowed_environments: Type.Array(Type.String({ minLength: 1 })),
    status: ApiKeyStatusSchema,
    expires_at: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
    /**
     * Approximate: the authenticator's touch is throttled and issued
     * fire-and-forget, so this can lag a live key's real last use.
     */
    last_used_at: Type.Union([
      Type.String({ format: 'date-time' }),
      Type.Null(),
    ]),
    created_at: Type.String({ format: 'date-time' }),
    /**
     * Who created the key and who last rotated it, by immutable username
     * (ADR-0027 as amended, #447). Null when the key predates the attribution
     * columns or nobody has rotated it: the list reports unknown rather than
     * guessing an account.
     */
    created_by: Type.Optional(
      Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    ),
    last_rotated_by: Type.Optional(
      Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    ),
  },
  { additionalProperties: false },
);

export type OrganizationApiKey = Static<typeof OrganizationApiKeySchema>;

/**
 * The response of every operation that mints a credential: creation and
 * rotation both return it, which is why the name says neither.
 *
 * `api_key` carries the raw credential on the first response only. Both
 * operations accept an optional `Idempotency-Key` (#303): a replay of the
 * completed request returns the same metadata with `api_key: null` and an
 * `Idempotent-Replay: true` header, because the raw credential is never
 * stored for replay — a caller that lost it rotates the returned key id.
 * The field name matches the centralized redaction key set on purpose, so a
 * record that reaches a logger is redacted by the mechanism rather than by
 * remembering to.
 */
export const OrganizationApiKeySecretResponseSchema = Type.Object(
  {
    // `Composite`, not `Intersect`: an `allOf` of two closed objects is
    // unsatisfiable, so every real response would fail the published contract.
    data: Type.Composite(
      [
        Type.Object({
          api_key: Type.Union([
            Type.String({
              // Every prefix a key may be issued under: the shared one carried by
              // every credential issued before ADR-0095 plus the per-environment
              // pair. Recognition only — the durable environment binding authorizes.
              pattern:
                '^(aihub_sk_|aihub_sandbox_|aihub_prod_)[A-Za-z0-9]{43}$',
            }),
            Type.Null(),
          ]),
        }),
        OrganizationApiKeySchema,
      ],
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export type OrganizationApiKeySecretResponse = Static<
  typeof OrganizationApiKeySecretResponseSchema
>;

/** Query parameters of the paginated inventory (ADR-0130, ADR-0251). */
export const ListOrganizationApiKeysQuerySchema = Type.Object(
  {
    limit: Type.Optional(Type.String()),
    cursor: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export type ListOrganizationApiKeysQuery = Static<
  typeof ListOrganizationApiKeysQuerySchema
>;

/**
 * One page of the live-credential inventory: revoked and internal keys are
 * absent, and `next_cursor` is null at the end of the traversal (ADR-0251).
 */
export const ListOrganizationApiKeysResponseSchema = Type.Object(
  {
    data: Type.Object(
      {
        api_keys: Type.Array(OrganizationApiKeySchema),
        next_cursor: NextCursorSchema,
      },
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export type ListOrganizationApiKeysResponse = Static<
  typeof ListOrganizationApiKeysResponseSchema
>;

/**
 * The withdrawn key. This is the only response from which the published
 * `revoked` status is reachable: listing omits revoked keys, and creation and
 * rotation return only active ones. `revoked_at` is deliberately absent — it
 * would be null in every other response carrying this shape, and when a key
 * was revoked belongs to the durable audit follow-up.
 */
export const RevokeOrganizationApiKeyResponseSchema = Type.Object(
  {
    data: OrganizationApiKeySchema,
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export type RevokeOrganizationApiKeyResponse = Static<
  typeof RevokeOrganizationApiKeyResponseSchema
>;
