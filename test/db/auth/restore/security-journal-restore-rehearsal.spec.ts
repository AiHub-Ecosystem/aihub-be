import {
  type SecurityJournalRestoreRehearsal,
  createSecurityJournalRestoreRehearsal,
} from './security-journal-restore-rehearsal.fixture';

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

it('previews without changing snapshot rows and reports exact outcomes and summaries', () => {
  expect(rehearsal.afterPreview).toEqual(rehearsal.before);
  expect(summary(rehearsal.previewLines)).toEqual({
    event: 'security_journal_reapply',
    mode: 'preview',
    held: 1,
    cancelled: 1,
    nothing_to_do: 1,
    applied: 0,
    would_apply: 15,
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
    cancelled: 1,
    nothing_to_do: 1,
    applied: 15,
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
    held: 18,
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
