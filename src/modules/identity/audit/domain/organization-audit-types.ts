export type OrganizationAuditAction =
  | 'organization.created'
  | 'organization.renamed'
  | 'organization.suspended'
  | 'organization.restored'
  | 'organization.identity_config_set'
  | 'organization.identity_issuer_released'
  | 'organization.entitlement_granted'
  | 'organization.terms_changed'
  | 'organization.writing_embed_origin_added'
  | 'organization.writing_embed_origin_removed'
  | 'organization.end_user_erasure_started'
  | 'invitation.sent'
  | 'invitation.resent'
  | 'invitation.accepted'
  | 'invitation.revoked'
  | 'membership.role_changed'
  | 'membership.disabled'
  | 'membership.owner_transferred'
  | 'membership.owner_attached'
  | 'api_key.created'
  | 'api_key.rotated'
  | 'api_key.revoked';

export type OrganizationAuditOutcome = 'applied' | 'denied';
export type OrganizationAuditActorSource =
  | 'authenticated_user'
  | 'self_declared_operator'
  | 'legacy_unknown';
export type OrganizationAuditWriteActorSource = Exclude<
  OrganizationAuditActorSource,
  'legacy_unknown'
>;

declare const organizationIdBrand: unique symbol;
declare const userAccountIdBrand: unique symbol;

/**
 * The two ID kinds the stamp receives positionally, branded so the compiler
 * refuses to swap them: the account whose request performed the act, and the
 * tenant it was performed in. A stamp carrying one in the other's place
 * attributes an action to the wrong tenant, which is an audit record that
 * cannot be believed.
 *
 * Draft fields are named and discriminated by `action`, so the compiler already
 * rejects a mismatched pair there; they stay `string`.
 */
export type OrganizationId = string & {
  readonly [organizationIdBrand]: never;
};
export type UserAccountId = string & {
  readonly [userAccountIdBrand]: never;
};

/** Brands a resolved Organization ID. */
export function organizationIdOf(value: string): OrganizationId {
  return value as OrganizationId;
}

/** Brands a resolved User Account ID: the acting account, never the tenant. */
export function userAccountIdOf(value: string): UserAccountId {
  return value as UserAccountId;
}

export type OrganizationAuditTargetType =
  | 'organization'
  | 'membership'
  | 'invitation'
  | 'api_key';

/**
 * Restated here rather than imported: domain code depends on itself, and the
 * application's membership role type belongs to a layer this one cannot see.
 */
export type OrganizationAuditRole = 'owner' | 'admin' | 'member';

/**
 * Why a recorded attempt was refused. Only refusals against a real target are
 * recorded, so both values name a decision about a target that exists.
 */
export type OrganizationAuditDenial =
  | 'insufficient_authority'
  | 'owner_required';

/** Everything an event carries that does not depend on which act it records. */
export interface OrganizationAuditStamp {
  readonly id: string;
  readonly organizationId: OrganizationId;
  readonly actorUserAccountId: UserAccountId;
  readonly actorSource: OrganizationAuditWriteActorSource;
  readonly requestId: string;
  readonly occurredAt: Date;
  readonly securityJournal?: {
    readonly entryId: string;
    readonly recordedAt: string;
  };
}

export interface OrganizationAuditEvent {
  readonly id: string;
  readonly organizationId: OrganizationId;
  readonly actorUserAccountId: UserAccountId;
  readonly actorSource: OrganizationAuditWriteActorSource;
  readonly action: OrganizationAuditAction;
  readonly outcome: OrganizationAuditOutcome;
  readonly targetType: OrganizationAuditTargetType;
  readonly targetId: string;
  readonly targetLabel: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  readonly occurredAt: Date;
}
