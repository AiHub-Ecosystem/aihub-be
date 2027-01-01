import type {
  OrganizationAuditDenial,
  OrganizationAuditRole,
} from './organization-audit-types';

interface OrganizationCreatedDraft {
  readonly action: 'organization.created';
  readonly organizationId: string;
  /** The name as created, removable by Audit redaction. */
  readonly name: string;
}

/**
 * A rename is labelled by the name it produced; the name it replaced travels
 * in `detail` and is removed with the label by Audit redaction (ADR-0043). A
 * refusal is labelled by the name the Organization kept, and the requested
 * name is left out: it is free text from a caller without authority.
 */
type OrganizationRenamedDraft =
  | {
      readonly action: 'organization.renamed';
      readonly organizationId: string;
      readonly name: string;
      readonly previousName: string;
      readonly denial?: undefined;
    }
  | {
      readonly action: 'organization.renamed';
      readonly organizationId: string;
      readonly name: string;
      readonly denial: OrganizationAuditDenial;
    };

/**
 * An operator act (ADR-0044). No reason travels with it: tenant owners read
 * `detail`, and redaction cannot reach it.
 */
interface OrganizationStatusDraft {
  readonly action: 'organization.suspended' | 'organization.restored';
  readonly organizationId: string;
  /** The current name, removable by Audit redaction. */
  readonly name: string;
}

interface OrganizationIdentityConfigSetDraft {
  readonly action: 'organization.identity_config_set';
  readonly organizationId: string;
  readonly issuer: string;
  readonly sourceKind: 'url' | 'inline';
  /**
   * RFC 7638 thumbprints of the public keys the configuration trusted after
   * this change (ADR-0049, #447). Swapping keys under the same issuer must
   * leave a record of which keys were trusted when.
   */
  readonly keyThumbprints: readonly string[];
}

interface OrganizationIdentityIssuerReleasedDraft {
  readonly action: 'organization.identity_issuer_released';
  readonly organizationId: string;
  readonly issuer: string;
}

interface OrganizationWritingEmbedOriginDraft {
  readonly action:
    | 'organization.writing_embed_origin_added'
    | 'organization.writing_embed_origin_removed';
  readonly organizationId: string;
  readonly embedId: string;
  readonly environment: string;
  readonly origin: string;
}

/**
 * Customer-initiated End-User erasure start (#2720). Carries the operation ID
 * only: never the End-User ID or the support reference.
 */
interface OrganizationEndUserErasureStartedDraft {
  readonly action: 'organization.end_user_erasure_started';
  readonly organizationId: string;
  readonly operationId: string;
}

interface OrganizationEntitlementGrantedDraft {
  readonly action: 'organization.entitlement_granted';
  readonly organizationId: string;
  readonly name: string;
  readonly entitlement: string;
}

/**
 * An operator act (#146). It names the terms that changed and never their
 * values: tenant owners and admins read `detail`, the event is immutable, and
 * a commercial figure is an operator's to state (ADR-0041, ADR-0044).
 */
interface OrganizationTermsChangedDraft {
  readonly action: 'organization.terms_changed';
  readonly organizationId: string;
  readonly name: string;
  readonly terms: readonly (
    | 'entitlements'
    | 'rate_limit_rpm'
    | 'max_concurrent'
    | 'monthly_request_quota'
    | 'hard_stop_on_quota'
  )[];
}

interface InvitationDraft {
  readonly action:
    | 'invitation.sent'
    | 'invitation.resent'
    | 'invitation.accepted';
  readonly invitationId: string;
  /** The normalized email, kept plaintext and removable by Audit redaction. */
  readonly email: string;
  readonly role: OrganizationAuditRole;
  /** The Email Delivery Request a sent or resent invitation queued (#441). */
  readonly emailDeliveryRequestId?: string;
}

interface InvitationRevokedDraft {
  readonly action: 'invitation.revoked';
  readonly invitationId: string;
  /** The normalized email, kept plaintext and removable by Audit redaction. */
  readonly email: string | null;
  readonly role: OrganizationAuditRole;
  readonly denial?: OrganizationAuditDenial;
}

interface RoleChangedDraft {
  readonly action: 'membership.role_changed';
  readonly targetUserAccountId: string;
  readonly username: string | null;
  readonly fromRole: OrganizationAuditRole;
  readonly toRole: OrganizationAuditRole;
  readonly denial?: OrganizationAuditDenial;
}

interface DisabledDraft {
  readonly action: 'membership.disabled';
  readonly targetUserAccountId: string;
  readonly username: string | null;
  readonly role: OrganizationAuditRole;
  readonly denial?: OrganizationAuditDenial;
  /** Set when Account closure ended the membership (ADR-0210). */
  readonly cause?: 'account_closure';
}

interface OwnerTransferredDraft {
  readonly action: 'membership.owner_transferred';
  readonly targetUserAccountId: string;
  readonly username: string | null;
  readonly fromRole: OrganizationAuditRole;
  readonly denial?: OrganizationAuditDenial;
}

/**
 * First Owner Attachment, an operator act (ADR-0045). The owner's membership is
 * the target and the operator the actor; `detail` carries the role, as an
 * accepted invitation's does.
 */
interface OwnerAttachedDraft {
  readonly action: 'membership.owner_attached';
  readonly targetUserAccountId: string;
  readonly username: string;
}

interface ApiKeyCreatedDraft {
  readonly action: 'api_key.created';
  readonly apiKeyId: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments: readonly string[];
}

interface ApiKeyRotatedDraft {
  readonly action: 'api_key.rotated';
  /** The key withdrawn by the rotation; the replacement is named in `detail`. */
  readonly apiKeyId: string;
  readonly name: string;
  /** The withdrawn key's own prefix: it is this event's target, not the replacement. */
  readonly keyPrefix: string;
  readonly replacementId: string;
  readonly replacementKeyPrefix: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments: readonly string[];
}

interface ApiKeyRevokedDraft {
  readonly action: 'api_key.revoked';
  readonly apiKeyId: string;
  readonly name: string;
  readonly keyPrefix: string;
}

export type OrganizationAuditDraft =
  | OrganizationCreatedDraft
  | OrganizationRenamedDraft
  | OrganizationStatusDraft
  | OrganizationIdentityConfigSetDraft
  | OrganizationIdentityIssuerReleasedDraft
  | OrganizationWritingEmbedOriginDraft
  | OrganizationEndUserErasureStartedDraft
  | OrganizationEntitlementGrantedDraft
  | OrganizationTermsChangedDraft
  | InvitationDraft
  | InvitationRevokedDraft
  | RoleChangedDraft
  | DisabledDraft
  | OwnerTransferredDraft
  | OwnerAttachedDraft
  | ApiKeyCreatedDraft
  | ApiKeyRotatedDraft
  | ApiKeyRevokedDraft;

export type MembershipMutationAuditDraft =
  | RoleChangedDraft
  | DisabledDraft
  | OwnerTransferredDraft;
