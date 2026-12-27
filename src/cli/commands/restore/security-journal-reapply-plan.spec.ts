import { netSecurityJournalEntries } from './security-journal-reapply-netting';
import {
  parseSecurityJournalPayload,
  securityJournalSinceBoundary,
} from './security-journal-reapply-plan';
import type { SecurityJournalPayloadRecord } from './security-journal-reapply-types';

const ORG = 'org_01J00000000000000000000001';
const USER = 'usr_01J00000000000000000000001';
const USER_2 = 'usr_01J00000000000000000000002';
const KEY = 'ak_01J00000000000000000000001';
const EMBED = 'emb_01J00000000000000000000001';
const END_USER = 'eu_01J00000000000000000000001';
const OPERATION = 'eue_01J00000000000000000000001';

const ACTS: readonly Readonly<Record<string, unknown>>[] = [
  {
    act: 'api_key.revoked',
    organization_id: ORG,
    user_account_id: null,
    state: { apiKeyId: KEY },
  },
  {
    act: 'api_key.rotated',
    organization_id: ORG,
    user_account_id: null,
    state: { apiKeyId: KEY, replacementId: 'ak_01J00000000000000000000002' },
  },
  {
    act: 'membership.removed',
    organization_id: ORG,
    user_account_id: USER,
    state: { role: 'member' },
  },
  {
    act: 'membership.role_demoted',
    organization_id: ORG,
    user_account_id: USER,
    state: { fromRole: 'admin', toRole: 'member' },
  },
  {
    act: 'membership.ownership_transferred',
    organization_id: ORG,
    user_account_id: null,
    state: { previousOwnerId: USER, newOwnerId: USER_2 },
  },
  {
    act: 'organization.suspended',
    organization_id: ORG,
    user_account_id: null,
    state: {},
  },
  {
    act: 'organization.restored',
    organization_id: ORG,
    user_account_id: null,
    state: {},
  },
  {
    act: 'organization.identity_config_set',
    organization_id: ORG,
    user_account_id: null,
    state: {
      issuer: 'https://issuer.example',
      jwksUrl: null,
      publicKeysJwks: null,
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
      revision: '4',
      jwksCacheVersion: '8',
    },
  },
  {
    act: 'organization.identity_issuer_released',
    organization_id: ORG,
    user_account_id: null,
    state: {
      issuer: 'https://issuer.example',
      revision: '5',
      jwksCacheVersion: '9',
    },
  },
  {
    act: 'writing_embed_origin.removed',
    organization_id: ORG,
    user_account_id: null,
    state: {
      embedId: EMBED,
      environment: 'production',
      origin: 'https://embed.example',
    },
  },
  {
    act: 'writing_embed_origin.added',
    organization_id: ORG,
    user_account_id: null,
    state: {
      embedId: EMBED,
      environment: 'production',
      origin: 'https://embed.example',
    },
  },
  {
    act: 'password.reset',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'password.changed',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'mfa.factor_enabled',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'mfa.factor_removed',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'mfa.recovery_codes_regenerated',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'mfa.recovery_code_consumed',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'user.disabled',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'user.restored',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'user.verification_reopened',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'user.closed',
    organization_id: null,
    user_account_id: USER,
    state: { reason: 'subject_request' },
  },
  {
    act: 'user.erasure_started',
    organization_id: null,
    user_account_id: USER,
    state: {},
  },
  {
    act: 'membership.reactivated',
    organization_id: ORG,
    user_account_id: USER,
    state: { role: 'member' },
  },
  {
    act: 'membership.role_promoted',
    organization_id: ORG,
    user_account_id: USER,
    state: { fromRole: 'member', toRole: 'admin' },
  },
  {
    act: 'customer_end_user.erasure_started',
    organization_id: ORG,
    user_account_id: null,
    state: { endUserId: END_USER, operationId: OPERATION },
  },
  {
    act: 'customer_end_user.erasure_abandoned',
    organization_id: ORG,
    user_account_id: null,
    state: { endUserId: END_USER, operationId: OPERATION },
  },
];

function line(
  id: string,
  item: Readonly<Record<string, unknown>>,
  recordedAt = '2026-12-20T09:00:00.000001Z',
  database = 'aihub',
): string {
  return JSON.stringify({ database, id, ...item, recorded_at: recordedAt });
}

function payload(
  item: Readonly<Record<string, unknown>>,
  id = 'sj_01J00000000000000000000001',
  recordedAt?: string,
  database?: string,
): SecurityJournalPayloadRecord {
  return parseSecurityJournalPayload(
    line(id, item, recordedAt, database),
    'aihub',
  )[0]!;
}

describe('Security journal restore parser', () => {
  it('accepts persisted API key and Customer End-User ids outside generator shapes', () => {
    const apiKey = {
      act: 'api_key.revoked',
      organization_id: 'org_local-development',
      user_account_id: null,
      state: { apiKeyId: 'ak_123456789012345678901234567' },
    };
    const endUser = {
      act: 'customer_end_user.erasure_started',
      organization_id: 'org_local-development',
      user_account_id: null,
      state: {
        endUserId: 'smoke-issue-9999-99999999',
        operationId: OPERATION,
      },
    };
    expect(
      parseSecurityJournalPayload(
        line('sj_01J00000000000000000000001', apiKey),
        'aihub',
      ),
    ).toHaveLength(1);
    expect(
      parseSecurityJournalPayload(
        line('sj_01J00000000000000000000002', endUser),
        'aihub',
      ),
    ).toHaveLength(1);
  });

  it.each(ACTS)('accepts each known act: $act', (item) => {
    expect(
      parseSecurityJournalPayload(
        line('sj_01J00000000000000000000001', item),
        'aihub',
      ),
    ).toHaveLength(1);
  });

  it.each([
    ['', 'security journal input is empty'],
    ['{', 'line 1: invalid_json'],
    [
      line('sj_01J00000000000000000000001', {
        act: 'mystery',
        organization_id: ORG,
        user_account_id: null,
        state: {},
      }),
      'line 1: unknown_act',
    ],
    [
      line('sj_01J00000000000000000000001', {
        act: 'organization.suspended',
        organization_id: ORG,
        user_account_id: null,
        state: {},
        extra: true,
      }),
      'line 1: unexpected_members',
    ],
    [
      line('sj_01J00000000000000000000001', {
        act: 'organization.suspended',
        organization_id: ORG,
        user_account_id: USER,
        state: {},
      }),
      'line 1: invalid_subject_ids',
    ],
    [
      line('sj_01J00000000000000000000001', {
        act: 'membership.removed',
        organization_id: ORG,
        user_account_id: USER,
        state: { role: 'root' },
      }),
      'line 1: invalid_role',
    ],
    [
      line('sj_01J00000000000000000000001', {
        act: 'organization.identity_issuer_released',
        organization_id: ORG,
        user_account_id: null,
        state: {
          issuer: 'https://issuer.example',
          revision: '4x',
          jwksCacheVersion: '1',
        },
      }),
      'line 1: invalid_version',
    ],
    [line("sj_bad'--", ACTS[5]!), 'line 1: invalid_id'],
    [
      line(
        'sj_01J00000000000000000000001',
        ACTS[5]!,
        '2026-02-30T09:00:00.000001Z',
      ),
      'line 1: invalid_recorded_at',
    ],
    [
      line(
        'sj_01J00000000000000000000001',
        ACTS[5]!,
        '2026-12-20T09:00:00.000001Z',
        'aihub_sandbox',
      ),
      'line 1: database_mismatch',
    ],
  ])('refuses invalid input with line and reason', (input, expected) => {
    expect(() => parseSecurityJournalPayload(input, 'aihub')).toThrow(expected);
  });

  it('deduplicates an identical shipped object and refuses changed content for the same id', () => {
    const entry = line('sj_01J00000000000000000000001', ACTS[5]!);
    expect(
      parseSecurityJournalPayload(`${entry}\n${entry}`, 'aihub'),
    ).toHaveLength(1);
    const changed = line('sj_01J00000000000000000000001', ACTS[6]!);
    expect(() =>
      parseSecurityJournalPayload(`${entry}\n${changed}`, 'aihub'),
    ).toThrow('line 2: duplicate_id_conflict');
  });

  it('refuses an Organization act in the Sandbox stream and rejects unknown JWK members', () => {
    expect(() =>
      parseSecurityJournalPayload(
        line(
          'sj_01J00000000000000000000001',
          ACTS[5]!,
          undefined,
          'aihub_sandbox',
        ),
        'aihub_sandbox',
      ),
    ).toThrow('line 1: sandbox_organization_act');
    const config = {
      ...ACTS[7]!,
      state: {
        ...(ACTS[7]!['state'] as Record<string, unknown>),
        publicKeysJwks: {
          keys: [{ kty: 'RSA', n: 'n', e: 'e', contact: 'private' }],
        },
      },
    };
    expect(() =>
      parseSecurityJournalPayload(
        line('sj_01J00000000000000000000001', config),
        'aihub',
      ),
    ).toThrow('line 1: invalid_jwk_member');
  });

  it('accepts legacy-invalid origins for removal events', () => {
    for (const origin of [
      'https://my_app.example.com',
      'https://a.example$(cmd)',
      "https://a'b.example",
      "https://a.example/'quoted",
    ]) {
      const record = {
        ...ACTS[9]!,
        state: { embedId: EMBED, environment: 'production', origin },
      };
      expect(
        parseSecurityJournalPayload(
          line('sj_01J00000000000000000000001', record),
          'aihub',
        )[0]?.entry,
      ).toMatchObject({ state: { origin } });
    }
  });

  it('refuses legacy-invalid origins in add events', () => {
    expect(() =>
      parseSecurityJournalPayload(
        line('sj_01J00000000000000000000001', {
          ...ACTS[10]!,
          state: {
            embedId: EMBED,
            environment: 'production',
            origin: 'https://*.example.com',
          },
        }),
        'aihub',
      ),
    ).toThrow('line 1: invalid_origin');
  });

  it('normalizes the one-hour overlap while retaining microseconds', () => {
    expect(securityJournalSinceBoundary('2026-12-20T09:00:00.123Z')).toBe(
      '2026-12-20T08:00:00.123Z',
    );
  });
});

describe('Security journal netting', () => {
  const plan = (items: readonly SecurityJournalPayloadRecord[]) =>
    netSecurityJournalEntries(items);

  it.each([
    ['organization suspension followed by restore', ACTS[5]!, ACTS[6]!],
    ['user disable followed by restore', ACTS[17]!, ACTS[18]!],
    ['user disable followed by verification reopen', ACTS[17]!, ACTS[19]!],
    ['embed removal followed by re-add', ACTS[9]!, ACTS[10]!],
    ['end-user erasure followed by abandon', ACTS[24]!, ACTS[25]!],
  ])(
    '%s cancels the restriction and settles the Lift',
    (_name, restriction, lift) => {
      const result = plan([
        payload(restriction, 'sj_01J00000000000000000000001'),
        payload(
          lift,
          'sj_01J00000000000000000000002',
          '2026-12-20T09:00:00.000002Z',
        ),
      ]);
      expect(result.map(({ outcome }) => outcome)).toEqual([
        'cancelled',
        'nothing_to_do',
      ]);
    },
  );

  it('uses microseconds and ids to keep recorded order', () => {
    const result = plan([
      payload(
        ACTS[7]!,
        'sj_01J00000000000000000000001',
        '2026-12-20T09:00:00.000002Z',
      ),
      payload(
        ACTS[8]!,
        'sj_01J00000000000000000000002',
        '2026-12-20T09:00:00.000001Z',
      ),
    ]);
    expect(result.map(({ record }) => record.id)).toEqual([
      'sj_01J00000000000000000000002',
      'sj_01J00000000000000000000001',
    ]);
  });

  it('nets membership changes per Organization and account without restoring ownership', () => {
    const result = plan([
      payload(ACTS[4]!, 'sj_01J00000000000000000000001'),
      payload(
        ACTS[3]!,
        'sj_01J00000000000000000000002',
        '2026-12-20T09:00:00.000002Z',
      ),
    ]);
    expect(result.map(({ outcome }) => outcome)).toEqual(['apply', 'apply']);
    const liftBeforeRestriction = plan([
      payload(ACTS[23]!, 'sj_01J00000000000000000000001'),
      payload(
        ACTS[2]!,
        'sj_01J00000000000000000000002',
        '2026-12-20T09:00:00.000002Z',
      ),
    ]);
    expect(liftBeforeRestriction.map(({ outcome }) => outcome)).toEqual([
      'cancelled',
      'apply',
    ]);
  });

  it('keeps the lower final reactivated membership role after removal', () => {
    const removed = {
      act: 'membership.removed',
      organization_id: ORG,
      user_account_id: USER,
      state: { role: 'admin' },
    };
    const reactivated = {
      ...ACTS[22]!,
      state: { role: 'member' },
    };
    const result = plan([
      payload(removed, 'sj_01J00000000000000000000001'),
      payload(
        reactivated,
        'sj_01J00000000000000000000002',
        '2026-12-20T09:00:00.000002Z',
      ),
    ]);
    expect(result.map(({ outcome }) => outcome)).toEqual([
      'cancelled',
      'apply',
    ]);
    expect(result[1]?.finalRole).toBe('member');
  });

  it.each([
    [
      'demoted then promoted',
      [
        {
          act: 'membership.role_demoted',
          organization_id: ORG,
          user_account_id: USER,
          state: { fromRole: 'owner', toRole: 'member' },
        },
        {
          act: 'membership.role_promoted',
          organization_id: ORG,
          user_account_id: USER,
          state: { fromRole: 'member', toRole: 'admin' },
        },
      ],
      'admin',
      [{ userAccountId: USER, role: 'admin' }],
    ],
    [
      'transferred then new owner demoted',
      [
        {
          act: 'membership.ownership_transferred',
          organization_id: ORG,
          user_account_id: null,
          state: { previousOwnerId: USER, newOwnerId: USER_2 },
        },
        {
          act: 'membership.role_demoted',
          organization_id: ORG,
          user_account_id: USER_2,
          state: { fromRole: 'owner', toRole: 'member' },
        },
      ],
      'member',
      [
        { userAccountId: USER, role: 'admin' },
        { userAccountId: USER_2, role: 'member' },
      ],
    ],
    [
      'transferred then new owner removed',
      [
        {
          act: 'membership.ownership_transferred',
          organization_id: ORG,
          user_account_id: null,
          state: { previousOwnerId: USER, newOwnerId: USER_2 },
        },
        {
          act: 'membership.removed',
          organization_id: ORG,
          user_account_id: USER_2,
          state: { role: 'owner' },
        },
      ],
      null,
      [
        { userAccountId: USER, role: 'admin' },
        { userAccountId: USER_2, role: null },
      ],
    ],
    [
      'transferred then previous owner removed',
      [
        {
          act: 'membership.ownership_transferred',
          organization_id: ORG,
          user_account_id: null,
          state: { previousOwnerId: USER, newOwnerId: USER_2 },
        },
        {
          act: 'membership.removed',
          organization_id: ORG,
          user_account_id: USER,
          state: { role: 'admin' },
        },
      ],
      null,
      [
        { userAccountId: USER_2, role: 'owner' },
        { userAccountId: USER, role: null },
      ],
    ],
  ])(
    '%s preserves the final role for each transfer side',
    (_name, entries, finalRole, expectedChanges) => {
      const result = plan([
        payload(entries[0]!, 'sj_01J00000000000000000000001'),
        payload(
          entries[1]!,
          'sj_01J00000000000000000000002',
          '2026-12-20T09:00:00.000002Z',
        ),
      ]);
      expect(
        result.filter(({ outcome }) => outcome === 'apply').at(-1)?.finalRole,
      ).toBe(finalRole);
      const actualChanges = result
        .filter(({ outcome }) => outcome === 'apply')
        .flatMap((item) => {
          if (item.membershipChanges !== undefined)
            return item.membershipChanges;
          if (
            item.finalRole !== undefined &&
            'userAccountId' in item.record.entry
          )
            return [
              {
                userAccountId: item.record.entry.userAccountId,
                role: item.finalRole,
              },
            ];
          return [];
        });
      expect(actualChanges).toEqual(expectedChanges);
    },
  );

  it('applies the final promotion after a demotion and never raises in the replay comparison', () => {
    const result = plan([
      payload(ACTS[3]!, 'sj_01J00000000000000000000001'),
      payload(
        {
          act: 'membership.role_promoted',
          organization_id: ORG,
          user_account_id: USER,
          state: { fromRole: 'member', toRole: 'admin' },
        },
        'sj_01J00000000000000000000002',
        '2026-12-20T09:00:00.000002Z',
      ),
    ]);
    expect(result.map(({ outcome }) => outcome)).toEqual([
      'cancelled',
      'apply',
    ]);
    expect(result[1]?.finalRole).toBe('admin');
  });

  it('does not net identity configuration entries', () => {
    const result = plan([
      payload(ACTS[7]!, 'sj_01J00000000000000000000001'),
      payload(
        ACTS[8]!,
        'sj_01J00000000000000000000002',
        '2026-12-20T09:00:00.000002Z',
      ),
    ]);
    expect(result.map(({ outcome }) => outcome)).toEqual(['apply', 'apply']);
  });
});
