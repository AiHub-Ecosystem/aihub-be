import {
  type OrganizationAuditDraft,
  type OrganizationAuditStamp,
  organizationAuditEvent,
  organizationIdOf,
  userAccountIdOf,
} from './organization-audit-event';

const STAMP: OrganizationAuditStamp = {
  id: 'oae_01J00000000000000000000000',
  organizationId: organizationIdOf('org_acme'),
  actorUserAccountId: userAccountIdOf('usr_01J00000000000000000000001'),
  actorSource: 'authenticated_user',
  requestId: 'req_01J00000000000000000000002',
  occurredAt: new Date('2026-09-21T10:00:00.000Z'),
};

describe('organizationAuditEvent', () => {
  it('records the granted entitlement in the Organization audit detail', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'organization.entitlement_granted',
      organizationId: 'org_acme',
      name: 'Acme',
      entitlement: 'speaking',
    });

    expect(event).toMatchObject({
      action: 'organization.entitlement_granted',
      targetType: 'organization',
      targetId: 'org_acme',
      targetLabel: 'Acme',
      detail: { entitlement: 'speaking' },
    });
  });

  it('records which commercial terms changed and none of their values', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'organization.terms_changed',
      organizationId: 'org_acme',
      name: 'Acme',
      terms: ['monthly_request_quota', 'hard_stop_on_quota'],
    });

    expect(event).toMatchObject({
      action: 'organization.terms_changed',
      outcome: 'applied',
      targetType: 'organization',
      targetId: 'org_acme',
      targetLabel: 'Acme',
    });
    expect(event.detail).toEqual({
      terms: ['monthly_request_quota', 'hard_stop_on_quota'],
    });
  });

  it('records an end-user erasure start with the operation id and no end-user id', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'organization.end_user_erasure_started',
      organizationId: 'org_acme',
      operationId: 'eue_01J00000000000000000000003',
    });

    expect(event).toEqual({
      ...STAMP,
      action: 'organization.end_user_erasure_started',
      outcome: 'applied',
      targetType: 'organization',
      targetId: 'org_acme',
      targetLabel: 'End-user erasure',
      detail: { operationId: 'eue_01J00000000000000000000003' },
    });
  });

  it('records a first owner attachment against the membership, labelled by the owner username', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'membership.owner_attached',
      targetUserAccountId: 'usr_01J00000000000000000000004',
      username: 'acme-owner',
    });

    expect(event).toEqual({
      ...STAMP,
      action: 'membership.owner_attached',
      outcome: 'applied',
      targetType: 'membership',
      targetId: 'usr_01J00000000000000000000004',
      targetLabel: 'acme-owner',
      detail: { role: 'owner' },
    });
  });

  it.each(['organization.suspended', 'organization.restored'] as const)(
    'records %s against the Organization under its current name with no detail',
    (action) => {
      const event = organizationAuditEvent(STAMP, {
        action,
        organizationId: 'org_acme',
        name: 'Acme',
      });

      expect(event).toEqual({
        ...STAMP,
        action,
        outcome: 'applied',
        targetType: 'organization',
        targetId: 'org_acme',
        targetLabel: 'Acme',
        detail: {},
      });
    },
  );

  it('records a rename against the Organization, labelled by the new name and keeping the previous one', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'organization.renamed',
      organizationId: 'org_acme',
      name: 'Acme Learning',
      previousName: 'Acme',
    });

    expect(event).toEqual({
      ...STAMP,
      action: 'organization.renamed',
      outcome: 'applied',
      targetType: 'organization',
      targetId: 'org_acme',
      targetLabel: 'Acme Learning',
      detail: { previousName: 'Acme' },
    });
  });

  it('records a refused rename under the current name and never the requested one', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'organization.renamed',
      organizationId: 'org_acme',
      name: 'Acme',
      denial: 'insufficient_authority',
    });

    expect(event.outcome).toBe('denied');
    expect(event.targetLabel).toBe('Acme');
    expect(event.detail).toEqual({ denial: 'insufficient_authority' });
  });

  it('records an invitation against the invitation, labelled by the invited email', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'invitation.sent',
      invitationId: 'oiv_01J00000000000000000000003',
      email: 'invitee@example.com',
      role: 'member',
    });

    expect(event).toEqual({
      ...STAMP,
      action: 'invitation.sent',
      outcome: 'applied',
      targetType: 'invitation',
      targetId: 'oiv_01J00000000000000000000003',
      targetLabel: 'invitee@example.com',
      detail: { role: 'member' },
    });
  });

  it('names the Email Delivery Request a sent invitation queued', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'invitation.resent',
      invitationId: 'oiv_01J00000000000000000000003',
      email: 'invitee@example.com',
      role: 'member',
      emailDeliveryRequestId: 'edr_01J00000000000000000000004',
    });

    expect(event.detail).toEqual({
      role: 'member',
      emailDeliveryRequestId: 'edr_01J00000000000000000000004',
    });
  });

  it('records an applied invitation revocation without token material', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'invitation.revoked',
      invitationId: 'oiv_01J00000000000000000000003',
      email: 'invitee@example.com',
      role: 'member',
    });

    expect(event).toEqual({
      ...STAMP,
      action: 'invitation.revoked',
      outcome: 'applied',
      targetType: 'invitation',
      targetId: 'oiv_01J00000000000000000000003',
      targetLabel: 'invitee@example.com',
      detail: { role: 'member' },
    });
  });

  it('records an invitation revocation denial against a real target', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'invitation.revoked',
      invitationId: 'oiv_01J00000000000000000000003',
      email: 'invitee@example.com',
      role: 'admin',
      denial: 'insufficient_authority',
    });

    expect(event.outcome).toBe('denied');
    expect(event.detail).toEqual({
      role: 'admin',
      denial: 'insufficient_authority',
    });
  });

  it('keeps the role a membership held before the change, not only the one it gained', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'membership.role_changed',
      targetUserAccountId: 'usr_01J00000000000000000000004',
      username: 'bob',
      fromRole: 'member',
      toRole: 'admin',
    });

    expect(event.detail).toEqual({ fromRole: 'member', toRole: 'admin' });
    expect(event.targetType).toBe('membership');
    expect(event.targetId).toBe('usr_01J00000000000000000000004');
    expect(event.targetLabel).toBe('bob');
  });

  it('records one transfer naming both parties rather than two role changes', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'membership.owner_transferred',
      targetUserAccountId: 'usr_01J00000000000000000000004',
      username: 'bob',
      fromRole: 'admin',
    });

    expect(event.action).toBe('membership.owner_transferred');
    expect(event.detail).toEqual({
      fromRole: 'admin',
      toRole: 'owner',
      previousOwnerRole: 'admin',
    });
  });

  it('records a denied transfer without copying the actor username', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'membership.owner_transferred',
      targetUserAccountId: 'usr_01J00000000000000000000004',
      username: 'bob',
      fromRole: 'admin',
      denial: 'insufficient_authority',
    });

    expect(event.outcome).toBe('denied');
    expect(event.detail).toEqual({
      fromRole: 'admin',
      denial: 'insufficient_authority',
    });
  });

  it('marks a refused attempt as denied and says why', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'membership.disabled',
      targetUserAccountId: 'usr_01J00000000000000000000004',
      username: 'bob',
      role: 'owner',
      denial: 'owner_required',
    });

    expect(event.outcome).toBe('denied');
    // A refusal never claims a transition: the membership stayed active.
    expect(event.detail).toEqual({ role: 'owner', denial: 'owner_required' });
  });

  it('records what a refused role change asked for, not a change that happened', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'membership.role_changed',
      targetUserAccountId: 'usr_01J00000000000000000000004',
      username: 'bob',
      fromRole: 'owner',
      toRole: 'member',
      denial: 'insufficient_authority',
    });

    expect(event.detail).toEqual({
      fromRole: 'owner',
      requestedRole: 'member',
      denial: 'insufficient_authority',
    });
  });

  it('treats an attempt with no denial as applied', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'membership.disabled',
      targetUserAccountId: 'usr_01J00000000000000000000004',
      username: 'bob',
      role: 'member',
    });

    expect(event.outcome).toBe('applied');
    expect(event.detail).toEqual({
      role: 'member',
      fromStatus: 'active',
      toStatus: 'disabled',
    });
  });

  it('says a membership ended because its account was closed', () => {
    const event = organizationAuditEvent(
      { ...STAMP, actorSource: 'self_declared_operator' },
      {
        action: 'membership.disabled',
        targetUserAccountId: 'usr_01J00000000000000000000004',
        username: 'bob',
        role: 'admin',
        cause: 'account_closure',
      },
    );

    expect(event.outcome).toBe('applied');
    expect(event.detail).toEqual({
      role: 'admin',
      fromStatus: 'active',
      toStatus: 'disabled',
      cause: 'account_closure',
    });
  });

  it('names the replacement a rotation installed beside the key it withdrew', () => {
    const event = organizationAuditEvent(STAMP, {
      action: 'api_key.rotated',
      apiKeyId: 'ak_01J00000000000000000000005',
      name: 'Prod backend',
      keyPrefix: 'aihub_sk_Z9y8X7',
      replacementId: 'ak_01J00000000000000000000006',
      replacementKeyPrefix: 'aihub_sk_A1b2C3',
      scopes: ['writing.grade'],
      allowedEnvironments: ['production'],
    });

    expect(event.targetId).toBe('ak_01J00000000000000000000005');
    expect(event.detail).toEqual({
      keyPrefix: 'aihub_sk_Z9y8X7',
      replacementId: 'ak_01J00000000000000000000006',
      replacementKeyPrefix: 'aihub_sk_A1b2C3',
      scopes: ['writing.grade'],
      allowedEnvironments: ['production'],
    });
  });

  it('carries no credential material for any act it can record', () => {
    const drafts: readonly OrganizationAuditDraft[] = [
      {
        action: 'invitation.accepted',
        invitationId: 'oiv_1',
        email: 'invitee@example.com',
        role: 'member',
      },
      {
        action: 'api_key.created',
        apiKeyId: 'ak_1',
        name: 'Prod backend',
        keyPrefix: 'aihub_sk_A1b2C3',
        scopes: ['writing.grade'],
        allowedEnvironments: ['production'],
      },
      {
        action: 'api_key.revoked',
        apiKeyId: 'ak_1',
        name: 'Prod backend',
        keyPrefix: 'aihub_sk_A1b2C3',
      },
    ];

    for (const draft of drafts) {
      const serialized = JSON.stringify(organizationAuditEvent(STAMP, draft));
      for (const forbidden of [
        'keyHash',
        'key_hash',
        'tokenHash',
        'token_hash',
        'password',
        'assertion',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    }
  });

  it('refuses a stamp that swaps the acting account for the tenant', () => {
    // Both are the same primitive, and a stamp carrying the tenant in the
    // actor's place attributes an act to the wrong tenant: an audit record that
    // cannot be believed. The brand makes that a compile error, so this line
    // fails the build if the brand is ever dropped.
    const swapped: OrganizationAuditStamp = {
      ...STAMP,
      // @ts-expect-error a User Account ID is not an Organization ID
      actorUserAccountId: organizationIdOf('usr_someone_else'),
    };

    expect(swapped.actorUserAccountId).toBe('usr_someone_else');
  });

  it('copies the stamped instant rather than aliasing the caller clock', () => {
    const occurredAt = new Date('2026-09-21T10:00:00.000Z');
    const event = organizationAuditEvent(
      { ...STAMP, occurredAt },
      {
        action: 'api_key.revoked',
        apiKeyId: 'ak_1',
        name: 'Prod backend',
        keyPrefix: 'aihub_sk_A1b2C3',
      },
    );

    occurredAt.setFullYear(1999);

    expect(event.occurredAt.toISOString()).toBe('2026-09-21T10:00:00.000Z');
  });
});
