import { type Static, Type } from '@sinclair/typebox';
import '@/contracts/date-time-format';
import {
  NextCursorSchema,
  ResponseMetaSchema,
} from '@/contracts/response-meta';

/**
 * Mirrors the action constraint the audit table enforces, so the published
 * contract and the schema name the same set. A new Audit action reaches this
 * list through the migration that adds it, never ahead of it.
 */
export const ORGANIZATION_AUDIT_ACTIONS = [
  'organization.created',
  'organization.renamed',
  'organization.suspended',
  'organization.restored',
  'organization.identity_config_set',
  'organization.identity_issuer_released',
  'organization.entitlement_granted',
  'organization.terms_changed',
  'organization.writing_embed_origin_added',
  'organization.writing_embed_origin_removed',
  'organization.end_user_erasure_started',
  'invitation.sent',
  'invitation.resent',
  'invitation.accepted',
  'invitation.revoked',
  'membership.role_changed',
  'membership.disabled',
  'membership.owner_transferred',
  'membership.owner_attached',
  'api_key.created',
  'api_key.rotated',
  'api_key.revoked',
] as const;

export const ORGANIZATION_AUDIT_OUTCOMES = ['applied', 'denied'] as const;
export const ORGANIZATION_AUDIT_ACTOR_SOURCES = [
  'authenticated_user',
  'self_declared_operator',
  'legacy_unknown',
] as const;

/**
 * The page bounds live here rather than beside the use case because three
 * places must agree on them: the parser that rejects a value outside the
 * range, the use case that asks the repository for one beyond the page, and
 * the published contract. Restating them in the OpenAPI document would let
 * the documentation drift from the validator without anything failing.
 */
export const DEFAULT_ORGANIZATION_AUDIT_PAGE_SIZE = 50;
export const MAX_ORGANIZATION_AUDIT_PAGE_SIZE = 200;
/** Every distinct action the vocabulary can hold; repeats add no meaning. */
export const MAX_ORGANIZATION_AUDIT_ACTION_FILTERS =
  ORGANIZATION_AUDIT_ACTIONS.length;

const OrganizationAuditActionQuerySchema = Type.Union(
  ORGANIZATION_AUDIT_ACTIONS.map((action) => Type.Literal(action)),
);
// The response may gain values; keep the request filter's accepted set exact.
const OrganizationAuditActionSchema = Type.String({
  'x-extensible-enum': [...ORGANIZATION_AUDIT_ACTIONS],
});

const OrganizationAuditOutcomeSchema = Type.Union(
  ORGANIZATION_AUDIT_OUTCOMES.map((outcome) => Type.Literal(outcome)),
);
const OrganizationAuditActorSourceSchema = Type.String({
  'x-extensible-enum': [...ORGANIZATION_AUDIT_ACTOR_SOURCES],
});

export const OrganizationAuditEventQuerySchema = Type.Object(
  {
    action: Type.Optional(
      Type.Union([
        OrganizationAuditActionQuerySchema,
        Type.Array(OrganizationAuditActionQuerySchema),
      ]),
    ),
    outcome: Type.Optional(OrganizationAuditOutcomeSchema),
    from: Type.Optional(Type.String()),
    to: Type.Optional(Type.String()),
    limit: Type.Optional(Type.String()),
    cursor: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export type OrganizationAuditEventQuery = Static<
  typeof OrganizationAuditEventQuerySchema
>;

const OrganizationAuditTargetTypeSchema = Type.Union([
  Type.Literal('organization'),
  Type.Literal('membership'),
  Type.Literal('invitation'),
  Type.Literal('api_key'),
]);

/**
 * The durable `target_id` is deliberately absent. For a membership target it
 * is the target's User Account ID, so publishing the column would hand out the
 * identifier this read exists to withhold; `target_type` and `target_label`
 * already say what was acted on and which one.
 *
 * `organization_id` is absent too: it is in the path and identical for every
 * event in the page.
 */
export const OrganizationAuditEventSchema = Type.Object(
  {
    event_id: Type.String({ pattern: '^oae_[0-9A-HJKMNP-TV-Z]{26}$' }),
    action: OrganizationAuditActionSchema,
    outcome: OrganizationAuditOutcomeSchema,
    actor_source: OrganizationAuditActorSourceSchema,
    target_type: OrganizationAuditTargetTypeSchema,
    /** `null` once Audit redaction has removed the label; the event stands. */
    target_label: NextCursorSchema,
    /**
     * Populated from the per-action whitelist the write path applies. It stays
     * open here rather than restating that whitelist: the closed draft union
     * is what keeps a credential out, and a second copy of the shape would
     * need editing for every new Audit action.
     */
    detail: Type.Record(Type.String(), Type.Unknown()),
    actor_username: Type.String({ minLength: 1 }),
    /** The request that produced the act, not the request reading it. */
    originating_request_id: Type.String({ minLength: 1 }),
    occurred_at: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);

export const ListOrganizationAuditEventsResponseSchema = Type.Object(
  {
    data: Type.Object(
      {
        events: Type.Array(OrganizationAuditEventSchema),
        /** `null` at the end of the trail. */
        next_cursor: NextCursorSchema,
      },
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export type ListOrganizationAuditEventsResponse = Static<
  typeof ListOrganizationAuditEventsResponseSchema
>;
