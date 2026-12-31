-- Customer-initiated End-User erasure joins the organization audit actions
-- (#2720). The previous check permits a strict subset of the widened values
-- below, replaced in the same transaction.

ALTER TABLE organization_audit_events
  DROP CONSTRAINT IF EXISTS organization_audit_events_action_check; -- squawk-ignore ban-drop-constraint -- existing check permits a strict subset of the widened values below, replaced in the same transaction; approved: #2720

ALTER TABLE organization_audit_events
  ADD CONSTRAINT organization_audit_events_action_check CHECK (action IN (
    'organization.created', 'organization.renamed',
    'organization.suspended', 'organization.restored',
    'organization.identity_config_set', 'organization.identity_issuer_released',
    'organization.entitlement_granted', 'organization.terms_changed',
    'organization.writing_embed_origin_added',
    'organization.writing_embed_origin_removed',
    'organization.end_user_erasure_started', 'invitation.sent',
    'invitation.resent', 'invitation.accepted', 'invitation.revoked',
    'membership.role_changed', 'membership.disabled',
    'membership.owner_transferred', 'membership.owner_attached',
    'api_key.created', 'api_key.rotated', 'api_key.revoked'
  )) NOT VALID;
