/**
 * Organization Audit Events: the durable, append-only record of organization
 * control-plane acts. ADR-0035 records the boundary.
 *
 * The draft union below is the `detail` whitelist made structural. Nothing
 * reaches an event except through one of these variants, so the ordinary way a
 * credential leaks into a table nobody can edit — serialising an input object —
 * has no expression here.
 */

import {
  type MembershipMutationAuditDraft,
  type OrganizationAuditDraft,
} from './organization-audit-drafts';
import {
  type OrganizationAuditAction,
  type OrganizationAuditActorSource,
  type OrganizationAuditDenial,
  type OrganizationAuditEvent,
  type OrganizationAuditOutcome,
  type OrganizationAuditStamp,
  type OrganizationAuditTargetType,
  type OrganizationAuditWriteActorSource,
  organizationIdOf,
  userAccountIdOf,
} from './organization-audit-types';

export {
  organizationIdOf,
  userAccountIdOf,
  type MembershipMutationAuditDraft,
  type OrganizationAuditAction,
  type OrganizationAuditActorSource,
  type OrganizationAuditDenial,
  type OrganizationAuditDraft,
  type OrganizationAuditEvent,
  type OrganizationAuditOutcome,
  type OrganizationAuditStamp,
  type OrganizationAuditTargetType,
  type OrganizationAuditWriteActorSource,
};

export function redactUnavailableMembershipAuditTarget(
  draft: MembershipMutationAuditDraft,
  targetAvailable: boolean,
): MembershipMutationAuditDraft {
  return targetAvailable ? draft : { ...draft, username: null };
}

interface Shape {
  readonly targetType: OrganizationAuditTargetType;
  readonly targetId: string;
  readonly targetLabel: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly outcome: OrganizationAuditOutcome;
}

function refusal(draft: {
  readonly denial?: OrganizationAuditDenial;
}): Pick<Shape, 'outcome'> & { readonly denial?: OrganizationAuditDenial } {
  return draft.denial === undefined
    ? { outcome: 'applied' }
    : { outcome: 'denied', denial: draft.denial };
}

function shape(draft: OrganizationAuditDraft): Shape {
  switch (draft.action) {
    // Commercial terms stay out of `detail`: they are an operator's to state,
    // and the Organization row already holds them.
    case 'organization.created':
    case 'organization.suspended':
    case 'organization.restored':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: draft.name,
        detail: {},
        outcome: 'applied',
      };
    case 'organization.identity_config_set':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: 'Identity configuration',
        detail: {
          issuer: draft.issuer,
          sourceKind: draft.sourceKind,
          keyThumbprints: [...draft.keyThumbprints],
        },
        outcome: 'applied',
      };
    case 'organization.identity_issuer_released':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: 'Identity issuer',
        detail: { issuer: draft.issuer },
        outcome: 'applied',
      };
    case 'organization.writing_embed_origin_added':
    case 'organization.writing_embed_origin_removed':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: 'Writing embed origins',
        detail: {
          embedId: draft.embedId,
          environment: draft.environment,
          origin: draft.origin,
        },
        outcome: 'applied',
      };
    case 'organization.end_user_erasure_started':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: 'End-user erasure',
        detail: { operationId: draft.operationId },
        outcome: 'applied',
      };
    case 'organization.entitlement_granted':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: draft.name,
        detail: { entitlement: draft.entitlement },
        outcome: 'applied',
      };
    case 'organization.terms_changed':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: draft.name,
        detail: { terms: [...draft.terms] },
        outcome: 'applied',
      };
    case 'organization.renamed':
      return {
        targetType: 'organization',
        targetId: draft.organizationId,
        targetLabel: draft.name,
        detail:
          'previousName' in draft
            ? { previousName: draft.previousName }
            : { denial: draft.denial },
        outcome: 'previousName' in draft ? 'applied' : 'denied',
      };
    case 'invitation.sent':
    case 'invitation.resent':
    case 'invitation.accepted':
      return {
        targetType: 'invitation',
        targetId: draft.invitationId,
        targetLabel: draft.email,
        detail:
          draft.emailDeliveryRequestId === undefined
            ? { role: draft.role }
            : {
                role: draft.role,
                emailDeliveryRequestId: draft.emailDeliveryRequestId,
              },
        outcome: 'applied',
      };
    case 'invitation.revoked': {
      const { outcome, denial } = refusal(draft);
      return {
        targetType: 'invitation',
        targetId: draft.invitationId,
        targetLabel: draft.email,
        detail:
          denial === undefined
            ? { role: draft.role }
            : { role: draft.role, denial },
        outcome,
      };
    }
    // A refused attempt carries what was asked for, never a transition: an
    // event that says `toRole` describes a change that did not happen.
    case 'membership.role_changed': {
      const { outcome, denial } = refusal(draft);
      return {
        targetType: 'membership',
        targetId: draft.targetUserAccountId,
        targetLabel: draft.username,
        detail:
          denial === undefined
            ? { fromRole: draft.fromRole, toRole: draft.toRole }
            : {
                fromRole: draft.fromRole,
                requestedRole: draft.toRole,
                denial,
              },
        outcome,
      };
    }
    case 'membership.disabled': {
      const { outcome, denial } = refusal(draft);
      return {
        targetType: 'membership',
        targetId: draft.targetUserAccountId,
        targetLabel: draft.username,
        detail:
          denial === undefined
            ? {
                role: draft.role,
                fromStatus: 'active',
                toStatus: 'disabled',
                ...(draft.cause === undefined ? {} : { cause: draft.cause }),
              }
            : { role: draft.role, denial },
        outcome,
      };
    }
    case 'membership.owner_transferred': {
      const { outcome, denial } = refusal(draft);
      return {
        targetType: 'membership',
        targetId: draft.targetUserAccountId,
        targetLabel: draft.username,
        detail:
          denial === undefined
            ? {
                fromRole: draft.fromRole,
                toRole: 'owner',
                previousOwnerRole: 'admin',
              }
            : {
                fromRole: draft.fromRole,
                denial,
              },
        outcome,
      };
    }
    case 'membership.owner_attached':
      return {
        targetType: 'membership',
        targetId: draft.targetUserAccountId,
        targetLabel: draft.username,
        detail: { role: 'owner' },
        outcome: 'applied',
      };
    case 'api_key.created':
      return {
        targetType: 'api_key',
        targetId: draft.apiKeyId,
        targetLabel: draft.name,
        detail: {
          keyPrefix: draft.keyPrefix,
          scopes: [...draft.scopes],
          allowedEnvironments: [...draft.allowedEnvironments],
        },
        outcome: 'applied',
      };
    case 'api_key.rotated':
      return {
        targetType: 'api_key',
        targetId: draft.apiKeyId,
        targetLabel: draft.name,
        detail: {
          keyPrefix: draft.keyPrefix,
          replacementId: draft.replacementId,
          replacementKeyPrefix: draft.replacementKeyPrefix,
          scopes: [...draft.scopes],
          allowedEnvironments: [...draft.allowedEnvironments],
        },
        outcome: 'applied',
      };
    case 'api_key.revoked':
      return {
        targetType: 'api_key',
        targetId: draft.apiKeyId,
        targetLabel: draft.name,
        detail: { keyPrefix: draft.keyPrefix },
        outcome: 'applied',
      };
  }
}

export function organizationAuditEvent(
  stamp: OrganizationAuditStamp,
  draft: OrganizationAuditDraft,
): OrganizationAuditEvent {
  const mapped = shape(draft);

  return {
    id: stamp.id,
    organizationId: stamp.organizationId,
    actorUserAccountId: stamp.actorUserAccountId,
    actorSource: stamp.actorSource,
    action: draft.action,
    outcome: mapped.outcome,
    targetType: mapped.targetType,
    targetId: mapped.targetId,
    targetLabel: mapped.targetLabel,
    detail:
      stamp.securityJournal === undefined
        ? mapped.detail
        : {
            ...mapped.detail,
            securityJournalEntryId: stamp.securityJournal.entryId,
            securityJournalRecordedAt: stamp.securityJournal.recordedAt,
          },
    requestId: stamp.requestId,
    occurredAt: new Date(stamp.occurredAt.getTime()),
  };
}
