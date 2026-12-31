import {
  type SecurityJournalRestoreRehearsal,
  createSecurityJournalRestoreRehearsal,
} from './security-journal-restore-rehearsal.fixture';

const NOT_WRITTEN = 'No replay act writes this table.';
let rehearsal: SecurityJournalRestoreRehearsal;

beforeAll(async () => {
  rehearsal = await createSecurityJournalRestoreRehearsal();
});

afterAll(async () => {
  await rehearsal?.cleanup();
});

function parsed(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('rehearsal output line is not an object');
  }
  return value as Record<string, unknown>;
}

function summary(lines: readonly string[]): Record<string, unknown> {
  const line = lines.at(-1);
  if (line === undefined) throw new Error('replay summary is missing');
  return parsed(line);
}

function outcome(
  lines: readonly string[],
  entryId: string,
): Record<string, unknown> {
  const entry = lines
    .map(parsed)
    .find(
      (line) =>
        line['entry_id'] === entryId && typeof line['outcome'] === 'string',
    );
  if (entry === undefined)
    throw new Error(`outcome line is missing for ${entryId}`);
  return entry;
}

function observations(index: number): Record<string, unknown> {
  const value = rehearsal.beforeObservations[index];
  if (value === undefined)
    throw new Error(`missing before observation ${index}`);
  return value;
}

function afterObservations(index: number): Record<string, unknown> {
  const value = rehearsal.afterObservations[index];
  if (value === undefined)
    throw new Error(`missing after observation ${index}`);
  return value;
}

function entryId(name: string, groupIndex = 0): string {
  const ids = observations(groupIndex)['entryIds'];
  if (typeof ids !== 'object' || ids === null || Array.isArray(ids)) {
    throw new Error('group entry ids are missing');
  }
  const value = (ids as Record<string, unknown>)[name];
  if (typeof value !== 'string')
    throw new Error(`entry id is missing: ${name}`);
  return value;
}

function accountId(name: string): string {
  const ids = groupCase(observations(2), 'accountIds');
  const value = ids[name];
  if (typeof value !== 'string')
    throw new Error(`account id is missing: ${name}`);
  return value;
}

function identityOutcome(name: string): void {
  const id = entryId(name, 1);
  expect(outcome(rehearsal.previewLines, id)['outcome']).toBe('would_apply');
  expect(outcome(rehearsal.applyLines, id)['outcome']).toBe('applied');
}

function accountOutcome(name: string): void {
  const id = entryId(name, 2);
  expect(outcome(rehearsal.previewLines, id)['outcome']).toBe('would_apply');
  expect(outcome(rehearsal.applyLines, id)['outcome']).toBe('applied');
}

function erasureOutcome(name: string): void {
  const id = entryId(name, 3);
  expect(outcome(rehearsal.previewLines, id)['outcome']).toBe('would_apply');
  expect(outcome(rehearsal.applyLines, id)['outcome']).toBe('applied');
}

function groupCase(
  source: Record<string, unknown>,
  name: string,
): Record<string, unknown> {
  const value = source[name];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`missing observation ${name}`);
  }
  return value as Record<string, unknown>;
}

it('API key revocation: authentication works before replay and is refused after', () => {
  const before = groupCase(observations(0), 'keyRevoked');
  const after = groupCase(afterObservations(0), 'keyRevoked');
  expect(before['key']).toBe(true);
  expect(after['key']).toBe('UNAUTHORIZED');
  expect(
    outcome(rehearsal.previewLines, entryId('keyRevoked'))['outcome'],
  ).toBe('would_apply');
  expect(outcome(rehearsal.applyLines, entryId('keyRevoked'))['outcome']).toBe(
    'applied',
  );
});

it('member removal: the membership resolves before replay and is disabled after', () => {
  const before = groupCase(observations(0), 'memberRemoved');
  const after = groupCase(afterObservations(0), 'memberRemoved');
  expect(before['removedMembership']).toMatchObject({ kind: 'active' });
  expect(after['removedMembership']).toMatchObject({ kind: 'disabled' });
  expect(
    outcome(rehearsal.previewLines, entryId('memberRemoved'))['outcome'],
  ).toBe('would_apply');
  expect(
    outcome(rehearsal.applyLines, entryId('memberRemoved'))['outcome'],
  ).toBe('applied');
});

it('demotion: the admin read is authorized before and refused after while membership stays active', () => {
  const before = groupCase(observations(0), 'adminDemoted');
  const after = groupCase(afterObservations(0), 'adminDemoted');
  expect(before['adminCanList']).toBe(true);
  expect(after['adminCanList']).toBe('FORBIDDEN');
  expect(after['demotedAdminMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'member' },
  });
  expect(
    outcome(rehearsal.previewLines, entryId('adminDemoted'))['outcome'],
  ).toBe('would_apply');
  expect(
    outcome(rehearsal.applyLines, entryId('adminDemoted'))['outcome'],
  ).toBe('applied');
});

it('ownership transfer to a snapshot account: the new owner takes over from the old owner', () => {
  const before = groupCase(observations(0), 'ownerTransfer');
  const after = groupCase(afterObservations(0), 'ownerTransfer');
  expect(before['actorMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'owner' },
  });
  expect(before['transferredMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'member' },
  });
  expect(after['actorMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'admin' },
  });
  expect(after['transferredMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'owner' },
  });
  expect(
    outcome(rehearsal.previewLines, entryId('ownerTransfer'))['outcome'],
  ).toBe('would_apply');
  expect(
    outcome(rehearsal.applyLines, entryId('ownerTransfer'))['outcome'],
  ).toBe('applied');
});

it('ownership transfer to an account created after the clone stays unresolved and keeps the snapshot owner', () => {
  const before = groupCase(observations(0), 'unavailableTransfer');
  const after = groupCase(afterObservations(0), 'unavailableTransfer');
  expect(before['actorMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'owner' },
  });
  expect(after['actorMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'owner' },
  });
  const id = entryId('unavailableTransfer');
  expect(outcome(rehearsal.applyLines, id)).toMatchObject({
    outcome: 'unresolved',
    reason: 'new_owner_unavailable',
  });
  expect(outcome(rehearsal.previewLines, id)).toMatchObject({
    outcome: 'unresolved',
    reason: 'new_owner_unavailable',
  });
  expect(rehearsal.unresolvedApply).toBe(1);
});

it('suspension: the API request is admitted before replay and refused after', () => {
  const before = groupCase(observations(0), 'suspended');
  const after = groupCase(afterObservations(0), 'suspended');
  expect(before['accessKey']).toBe(true);
  expect(after['accessKey']).toBe('FORBIDDEN');
  expect(outcome(rehearsal.previewLines, entryId('suspended'))['outcome']).toBe(
    'would_apply',
  );
  expect(outcome(rehearsal.applyLines, entryId('suspended'))['outcome']).toBe(
    'applied',
  );
});

it('withdrawn suspension stays admitted and is netted without applying a status change', () => {
  const before = groupCase(observations(0), 'withdrawn');
  const after = groupCase(afterObservations(0), 'withdrawn');
  expect(before['accessKey']).toBe(true);
  expect(after['accessKey']).toBe(true);
  expect(
    outcome(rehearsal.applyLines, entryId('withdrawnSuspension'))['outcome'],
  ).toBe('cancelled');
  expect(
    outcome(rehearsal.applyLines, entryId('withdrawnRestore'))['outcome'],
  ).toBe('nothing_to_do');
});

it('untouched key, member, admin, owner and Organization still work', () => {
  const before = groupCase(observations(0), 'untouched');
  const after = groupCase(afterObservations(0), 'untouched');
  expect(before['accessKey']).toBe(true);
  expect(after['accessKey']).toBe(true);
  expect(before['removedMembership']).toMatchObject({ kind: 'active' });
  expect(after['removedMembership']).toMatchObject({ kind: 'active' });
  expect(before['demotedAdminMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'admin' },
  });
  expect(after['demotedAdminMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'admin' },
  });
  expect(before['adminCanList']).toBe(true);
  expect(after['adminCanList']).toBe(true);
  expect(before['actorMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'owner' },
  });
  expect(after['actorMembership']).toMatchObject({
    kind: 'active',
    membership: { role: 'owner' },
  });
});

it('every rehearsal Organization retains an active owner with an active account', () => {
  const owners = afterObservations(0)['activeApprovedOwners'];
  const ownerRows = owners as Record<string, unknown>[];
  const organizations = afterObservations(0)['organizationStatuses'] as Record<
    string,
    unknown
  >[];
  expect(
    [
      ...new Set(ownerRows.map((owner) => String(owner['organization_id']))),
    ].sort(),
  ).toEqual(
    organizations.map((organization) => String(organization['id'])).sort(),
  );
  expect(
    ownerRows.every(
      (owner) =>
        owner['membership_status'] === 'active' &&
        owner['account_status'] === 'active',
    ),
  ).toBe(true);
});

it('retires signing key K1 and accepts replacement K2', () => {
  const before = groupCase(observations(1), 'retired');
  const after = groupCase(afterObservations(1), 'retired');
  expect(before).toEqual({
    oldKey: 'accepted',
    newKey: 'INVALID_USER_IDENTITY',
  });
  expect(after).toEqual({
    oldKey: 'INVALID_USER_IDENTITY',
    newKey: 'accepted',
  });
  identityOutcome('retired');
});

it('disables the identity configuration and refuses its assertion', () => {
  expect(observations(1)['disabled']).toBe('accepted');
  expect(afterObservations(1)['disabled']).toBe('INVALID_USER_IDENTITY');
  identityOutcome('disabled');
});

it('releases Organization A issuer and transfers the claim to Organization B', () => {
  expect(observations(1)['issuerA']).toBe('accepted');
  expect(observations(1)['issuerACacheFetches']).toBe(0);
  expect(observations(1)['issuerB']).toBe('INVALID_USER_IDENTITY');
  expect(afterObservations(1)['issuerA']).toBe('INVALID_USER_IDENTITY');
  expect(afterObservations(1)['issuerB']).toBe('accepted');
  identityOutcome('issuerRelease');
  identityOutcome('issuerClaim');
});

it('leaves an untouched Organization and issuer usable', () => {
  expect(observations(1)['untouched']).toBe('accepted');
  expect(afterObservations(1)['untouched']).toBe('accepted');
});

it('ignores surviving retired-key JWKS cache entries after the version-margin replay', () => {
  const before = groupCase(observations(1), 'cache');
  const after = groupCase(afterObservations(1), 'cache');
  expect(before).toMatchObject({
    retired: 'accepted',
    cacheFetchesForRetiredKey: 0,
  });
  expect(after).toMatchObject({
    retired: 'INVALID_USER_IDENTITY',
    replacement: 'accepted',
  });
  expect(groupCase(afterObservations(1), 'retired')).toEqual({
    oldKey: 'INVALID_USER_IDENTITY',
    newKey: 'accepted',
  });
  expect(after['version']).toBe('1000041');
  identityOutcome('retired');
  identityOutcome('cache');
});

it('password reset: the old password and Web Session work before replay and are refused after', () => {
  expect(groupCase(observations(2), 'passwordReset')).toEqual({
    signIn: true,
    webSession: true,
  });
  expect(groupCase(afterObservations(2), 'passwordReset')).toEqual({
    signIn: 'AUTH_CREDENTIALS_INVALID',
    webSession: false,
  });
  accountOutcome('passwordReset');
});

it('password change: the old password is refused after replay', () => {
  expect(groupCase(observations(2), 'passwordChange')).toEqual({
    signIn: true,
  });
  expect(groupCase(afterObservations(2), 'passwordChange')).toEqual({
    signIn: 'AUTH_CREDENTIALS_INVALID',
  });
  accountOutcome('passwordChange');
});

it('second-factor removal: the old TOTP proves the second step before replay and is refused after', () => {
  expect(groupCase(observations(2), 'factorChange')).toEqual({
    signIn: true,
    secondFactor: 'proved',
  });
  expect(groupCase(afterObservations(2), 'factorChange')).toEqual({
    signIn: 'AUTH_CREDENTIALS_INVALID',
    secondFactor: 'invalid',
  });
  accountOutcome('factorChange');
});

it('recovery-code use: every restored recovery code is refused after replay', () => {
  expect(groupCase(observations(2), 'recoveryUse')).toEqual({
    signIn: true,
    secondFactor: 'proved',
    usedCode: true,
    otherCode: true,
    webSession: true,
  });
  expect(groupCase(afterObservations(2), 'recoveryUse')).toEqual({
    signIn: true,
    secondFactor: 'proved',
    usedCode: false,
    otherCode: false,
    webSession: true,
  });
  accountOutcome('recoveryUse');
});

it('account disablement: sign-in and a pre-clone Web Session are refused after replay', () => {
  expect(groupCase(observations(2), 'disabled')).toEqual({
    signIn: true,
    webSession: true,
  });
  expect(groupCase(afterObservations(2), 'disabled')).toEqual({
    signIn: 'AUTH_CREDENTIALS_INVALID',
    webSession: false,
  });
  accountOutcome('disabled');
});

it('untouched account password and second factor keep working', () => {
  expect(groupCase(observations(2), 'untouched')).toEqual({
    signIn: true,
    factor: 'proved',
  });
  expect(groupCase(afterObservations(2), 'untouched')).toEqual({
    signIn: true,
    factor: 'proved',
  });
});

it('closure erases the member after sign-in works, removes its avatar and leaves the owner', () => {
  const before = observations(3)['closedAccount'] as Record<string, unknown>;
  const after = afterObservations(3)['closedAccount'] as Record<
    string,
    unknown
  >;
  const userId = observations(3)['closedUserId'];
  expect(before['signIn']).toBe(true);
  expect(observations(3)['avatarStillPresent']).toBe(true);
  expect(after['signIn']).toBe('AUTH_CREDENTIALS_INVALID');
  expect(after).toMatchObject({
    account: { status: 'closed' },
    workflow: 'completed',
  });
  expect((after['account'] as Record<string, unknown>)['username']).not.toBe(
    observations(3)['originalUsername'],
  );
  expect(rehearsal.afterApply.authIdentities).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ user_account_id: userId }),
    ]),
  );
  for (const table of [
    'mfaFactors',
    'recoveryCodes',
    'webSessions',
    'refreshTokens',
    'verificationTokens',
    'passwordResetTokens',
    'invitations',
  ] as const) {
    expect(
      (rehearsal.afterApply[table] as Record<string, unknown>[]).filter(
        (row) => row['user_account_id'] === userId,
      ),
    ).toEqual([]);
  }
  expect(rehearsal.afterApply.members).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        organization_id: observations(3)['organizationId'],
        user_account_id: userId,
        role: 'member',
        status: 'disabled',
      }),
      expect.objectContaining({
        organization_id: observations(3)['organizationId'],
        user_account_id: rehearsal.actorId,
        role: 'owner',
        status: 'active',
      }),
    ]),
  );
  expect(afterObservations(3)['avatarDeletes']).toEqual([
    observations(3)['avatarObjectKey'],
  ]);
  expect(afterObservations(3)['avatarStillPresent']).toBe(false);
  erasureOutcome('ownerTransfer');
  const id = entryId('closed', 3);
  expect(outcome(rehearsal.previewLines, id)['outcome']).toBe('would_apply');
  expect(outcome(rehearsal.applyLines, id)['outcome']).toBe('applied');
  expect(rehearsal.afterApply.members).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        organization_id: observations(3)['organizationId'],
        user_account_id: rehearsal.actorId,
        role: 'owner',
        status: 'active',
      }),
      expect.objectContaining({
        organization_id: observations(3)['organizationId'],
        user_account_id: userId,
        role: 'member',
        status: 'disabled',
      }),
    ]),
  );
  expect(rehearsal.afterApply.avatars).toEqual([]);
  expect(
    (
      rehearsal.afterApply.avatarUploadGrants as Record<string, unknown>[]
    ).filter((row) => row['user_account_id'] === userId),
  ).toEqual([]);
  const auditRowsBefore = (
    rehearsal.before.avatarAudits as Record<string, unknown>[]
  ).filter((row) => row['user_account_id'] === userId);
  const auditRowsAfter = (
    rehearsal.afterApply.avatarAudits as Record<string, unknown>[]
  ).filter((row) => row['user_account_id'] === userId);
  expect(auditRowsBefore).toHaveLength(1);
  // Avatar audit history is append-only under ADR-0214 decision 6.
  expect(auditRowsAfter).toEqual(auditRowsBefore);
  expect(rehearsal.afterSecondApply.avatarAudits).toEqual(
    rehearsal.before.avatarAudits,
  );
  expect(JSON.stringify(rehearsal.before)).toContain(
    observations(3)['originalUsername'],
  );
  expect(JSON.stringify(rehearsal.before)).toContain(
    observations(3)['originalEmail'],
  );
  expect(JSON.stringify(rehearsal.afterApply)).not.toContain(
    observations(3)['originalUsername'],
  );
  expect(JSON.stringify(rehearsal.afterApply)).not.toContain(
    observations(3)['originalEmail'],
  );
  const targetEmailRows = (
    rehearsal.afterApply.emailRequests as Record<string, unknown>[]
  ).filter((row) => row['user_account_id'] === userId);
  expect(targetEmailRows).toEqual([
    expect.objectContaining({
      status: 'cancelled',
      payload_ciphertext: null,
      cancel_reason: 'not_actionable',
    }),
  ]);
});

it('transfers the sole owner before replaying that owner account closure', () => {
  expect(observations(3)['ownerChain']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        organization_id: observations(3)['ownerChainOrganizationId'],
        user_account_id: rehearsal.actorId,
        role: 'member',
        status: 'active',
      }),
      expect.objectContaining({
        organization_id: observations(3)['ownerChainOrganizationId'],
        user_account_id: observations(3)['closedUserId'],
        role: 'owner',
        status: 'active',
      }),
    ]),
  );
  expect(afterObservations(3)['ownerChain']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        organization_id: observations(3)['ownerChainOrganizationId'],
        user_account_id: rehearsal.actorId,
        role: 'owner',
        status: 'active',
      }),
      expect.objectContaining({
        organization_id: observations(3)['ownerChainOrganizationId'],
        user_account_id: observations(3)['closedUserId'],
        role: 'admin',
        status: 'disabled',
      }),
    ]),
  );
  expect(
    outcome(rehearsal.applyLines, entryId('ownerTransfer', 3))['outcome'],
  ).toBe('applied');
  expect(outcome(rehearsal.applyLines, entryId('closed', 3))['outcome']).toBe(
    'applied',
  );
});

it('nets the first transfer, then attaches C before removing snapshot owner A', () => {
  const before = observations(3);
  const after = afterObservations(3);
  const accounts = before['nettingChainAccounts'] as {
    id: string;
    username: string;
  }[];
  const organizationId = before['nettingChainOrganizationId'];
  const a = accounts[0];
  const b = accounts[1];
  const c = accounts[2];
  if (a === undefined || b === undefined || c === undefined)
    throw new Error('netting chain accounts are missing');
  const rows = after['nettingChain'] as {
    organization_id: string;
    user_account_id: string;
    role: string;
    status: string;
  }[];
  const byId = rows
    .map(({ organization_id, user_account_id, role, status }) => ({
      organization_id,
      user_account_id,
      role,
      status,
    }))
    .sort((left, right) =>
      left.user_account_id.localeCompare(right.user_account_id),
    );
  expect(byId).toEqual(
    [
      {
        organization_id: organizationId,
        user_account_id: a.id,
        role: 'owner',
        status: 'disabled',
      },
      {
        organization_id: organizationId,
        user_account_id: b.id,
        // Replay attaches the new owner but never promotes anyone else.
        role: 'member',
        status: 'active',
      },
      {
        organization_id: organizationId,
        user_account_id: c.id,
        role: 'owner',
        status: 'active',
      },
    ].sort((left, right) =>
      left.user_account_id.localeCompare(right.user_account_id),
    ),
  );
  expect(
    outcome(rehearsal.previewLines, entryId('netTransferToB', 3))['outcome'],
  ).toBe('cancelled');
  expect(
    outcome(rehearsal.previewLines, entryId('netRemoveA', 3))['outcome'],
  ).toBe('would_apply');
  expect(
    outcome(rehearsal.previewLines, entryId('netTransferToC', 3))['outcome'],
  ).toBe('would_apply');
  expect(
    outcome(rehearsal.applyLines, entryId('netTransferToB', 3))['outcome'],
  ).toBe('cancelled');
  expect(
    outcome(rehearsal.applyLines, entryId('netRemoveA', 3))['outcome'],
  ).toBe('applied');
  expect(
    outcome(rehearsal.applyLines, entryId('netTransferToC', 3))['outcome'],
  ).toBe('applied');
});

it('recreates the Customer End-User erasure fence and leaves another subject admitted', () => {
  const before = observations(3);
  const after = afterObservations(3);
  expect(before['endUser']).toEqual({ fenced: false, otherFenced: false });
  expect(before['untouchedAccountSignIn']).toBe(true);
  expect(before['endUserWorkflow']).toBeNull();
  expect(after['endUser']).toEqual({ fenced: true, otherFenced: false });
  expect(after['untouchedAccountSignIn']).toBe(true);
  expect(after['endUserWorkflow']).toEqual({
    operation_id: after['operationId'],
    end_user_id: after['endUserId'],
    status: 'in_progress',
  });
  const operationId = after['operationId'];
  const steps = (
    rehearsal.afterApply.endUserSteps as Record<string, unknown>[]
  ).filter((step) => step['operation_id'] === operationId);
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.every((step) => step['status'] === 'pending')).toBe(true);
  erasureOutcome('endUser');
});

it('second apply holds the closure and End-User markers', () => {
  for (const name of ['closed', 'endUser', 'ownerTransfer'])
    expect(
      outcome(rehearsal.secondApplyLines, entryId(name, 3))['outcome'],
    ).toBe('held');
});

it('reports the unresolved Organization and accounts to contact', () => {
  const contact = rehearsal.applyLines
    .map(parsed)
    .find((line) => line['event'] === 'security_journal_contacts');
  expect(contact).toEqual({
    event: 'security_journal_contacts',
    organizations: [observations(0)['unavailableTransferOrganizationId']],
    user_accounts: [
      accountId('passwordChange'),
      accountId('passwordReset'),
      accountId('disabled'),
      accountId('factorChange'),
      accountId('recoveryUse'),
    ].sort(),
  });
  const withdrawn = rehearsal.applyLines
    .map(parsed)
    .find(
      (line) =>
        line['event'] === 'security_journal_withdrawn_after_restore_point',
    );
  expect(withdrawn).toEqual({
    event: 'security_journal_withdrawn_after_restore_point',
    entries: [],
  });
});

it('keeps the replay output and unresolved error messages free of personal data and credentials', () => {
  const lines = [
    ...rehearsal.previewLines,
    ...rehearsal.applyLines,
    ...rehearsal.secondApplyLines,
    ...rehearsal.errorMessages,
  ].join('\n');
  expect(rehearsal.sensitiveValues.length).toBeGreaterThanOrEqual(40);
  for (const value of rehearsal.sensitiveValues.filter(
    (value) => value.length >= 8,
  ))
    expect(lines).not.toContain(value);
});

it('does not queue mail during replay beyond the closure cancellation', () => {
  const before = rehearsal.before.emailRequests as Record<string, unknown>[];
  const after = rehearsal.afterApply.emailRequests as Record<string, unknown>[];
  expect(after).toHaveLength(before.length);
  expect(before).toHaveLength(1);
  expect(after[0]).toMatchObject({
    id: before[0]?.['id'],
    status: 'cancelled',
    payload_ciphertext: null,
    cancel_reason: 'not_actionable',
  });
});

it('accounts for every database table in snapshots or explicit exclusions', async () => {
  const tracked = [
    'organizations',
    'organization_members',
    'api_keys',
    'organization_audit_events',
    'security_journal',
    'organization_identity_configs',
    'user_accounts',
    'auth_identities',
    'user_mfa_factors',
    'user_mfa_recovery_codes',
    'web_sessions',
    'refresh_tokens',
    'email_verification_tokens',
    'password_reset_tokens',
    'user_account_status_audits',
    'user_account_erasure_workflows',
    'user_account_erasure_steps',
    'end_user_erasure_workflows',
    'end_user_erasure_steps',
    'user_avatars',
    'user_avatar_audits',
    'user_avatar_upload_grants',
    'writing_embed_configs',
    'email_delivery_requests',
    'organization_invitations',
  ];
  const ignored = new Map([
    [
      'schema_migrations',
      'Append-only SQL migration ledger; replay acts do not change it.',
    ],
    ['usage_records', 'Usage data is not changed by these replay acts.'],
    [
      'idempotency_records',
      'Request idempotency data is not changed by these replay acts.',
    ],
    ['speaking_audio_upload_intents', NOT_WRITTEN],
    ['speaking_audio_assets', NOT_WRITTEN],
    ['sandbox_dispatch_reservations', NOT_WRITTEN],
    ['writing_practice_exercises', NOT_WRITTEN],
    ['writing_practice_attempts', NOT_WRITTEN],
    [
      'avatar_pending_publications',
      'Avatar erasure reads pending publications as a deletion gate but does not change them.',
    ],
    ['notification_events', NOT_WRITTEN],
    ['dispatch_attempts', NOT_WRITTEN],
    ['writing_chart_uploads', NOT_WRITTEN],
    ['writing_chart_revocation_audits', NOT_WRITTEN],
    ['writing_practice_session_assignments', NOT_WRITTEN],
    ['writing_practice_dev_control', NOT_WRITTEN],
    ['writing_practice_dev_attempts', NOT_WRITTEN],
    ['writing_practice_grades', NOT_WRITTEN],
    ['operation_suspensions', NOT_WRITTEN],
    ['operation_suspension_audits', NOT_WRITTEN],
    ['email_daily_send_budgets', NOT_WRITTEN],
    ['auth_email_recipient_rate_limits', NOT_WRITTEN],
    ['auth_registration_attempt_counters', NOT_WRITTEN],
    ['operator_redis_failures', NOT_WRITTEN],
    ['public_api_major_usage', NOT_WRITTEN],
    ['public_api_major_usage_dropped_interval', NOT_WRITTEN],
    ['public_api_major_usage_coverage', NOT_WRITTEN],
    ['public_api_major_unattributed_usage', NOT_WRITTEN],
    ['user_access_token_revocations', NOT_WRITTEN],
    ['speaking_v2_result_ownership', NOT_WRITTEN],
    ['speaking_grading_jobs', NOT_WRITTEN],
    ['speaking_audio_publication_protocol', NOT_WRITTEN],
    ['speaking_audio_publication_reservations', NOT_WRITTEN],
    ['undelivered_responses', NOT_WRITTEN],
    ['undeliverable_recipients', NOT_WRITTEN],
    ['resend_webhook_events', NOT_WRITTEN],
    ['billing_adjustments', NOT_WRITTEN],
    ['billing_month_closures', NOT_WRITTEN],
    ['sandbox_allowance_defaults', NOT_WRITTEN],
    ['sandbox_allowance_overrides', NOT_WRITTEN],
    ['writing_embed_sessions', NOT_WRITTEN],
    ['writing_embed_grade_reservations', NOT_WRITTEN],
    [
      'legal_acceptances',
      'Append-only; a closed account keeps its rows (ADR-0285), and no replay act writes one.',
    ],
  ]);
  const tableNames = await rehearsal.databaseTableNames();
  expect([...tracked, ...ignored.keys()].sort()).toEqual(tableNames.sort());
});

it('previews without changing snapshot rows and reports exact outcomes and summaries', () => {
  expect(rehearsal.afterPreview).toEqual(rehearsal.before);
  expect(summary(rehearsal.previewLines)).toEqual({
    event: 'security_journal_reapply',
    mode: 'preview',
    held: 1,
    cancelled: 2,
    nothing_to_do: 1,
    applied: 0,
    would_apply: 20,
    already_satisfied: 0,
    absent: 0,
    unresolved: 1,
    withdrawn: 0,
  });
  expect(outcome(rehearsal.previewLines, entryId('held'))['outcome']).toBe(
    'held',
  );
  expect(summary(rehearsal.applyLines)).toEqual({
    event: 'security_journal_reapply',
    mode: 'apply',
    held: 1,
    cancelled: 2,
    nothing_to_do: 1,
    applied: 20,
    would_apply: 0,
    already_satisfied: 0,
    absent: 0,
    unresolved: 1,
    withdrawn: 0,
  });
  expect(rehearsal.unresolvedApply).toBe(1);
});

it('holds every settled entry on the second run without changing rows', () => {
  expect(rehearsal.afterSecondApply).toEqual(rehearsal.afterApply);
  expect(rehearsal.unresolvedSecondApply).toBe(1);
  expect(
    outcome(rehearsal.secondApplyLines, entryId('withdrawnSuspension'))[
      'outcome'
    ],
  ).toBe('held');
  expect(
    outcome(rehearsal.secondApplyLines, entryId('withdrawnRestore'))['outcome'],
  ).toBe('held');
  expect(summary(rehearsal.secondApplyLines)).toEqual({
    event: 'security_journal_reapply',
    mode: 'apply',
    held: 24,
    cancelled: 0,
    nothing_to_do: 0,
    applied: 0,
    would_apply: 0,
    already_satisfied: 0,
    absent: 0,
    unresolved: 1,
    withdrawn: 0,
  });
});
