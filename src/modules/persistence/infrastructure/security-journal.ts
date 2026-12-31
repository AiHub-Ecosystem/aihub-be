import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { param } from '@prisma/orm-postgres/runtime';
import { executeRaw } from './prisma-raw';
import type { PrismaClient } from './prisma-runtime';

/**
 * The Security journal vocabulary (ADR-0263, ADR-0278).
 *
 * Every restrictive security act writes one entry in its own transaction, and
 * every withdrawal writes a Lift entry that cancels the earlier restriction.
 * The union below is the state whitelist made structural: an entry carries
 * only identifiers, enum-like codes, roles, and the public identity
 * configuration. It never carries a credential, token, hash, email, username,
 * actor id, or free text.
 */

type SecurityJournalRole = 'owner' | 'admin' | 'member';
type SecurityJournalEnvironment = 'production' | 'sandbox';
type SecurityJournalClosureReason = 'subject_request' | 'operator_decision';

/** A state that carries nothing beyond the act and the subject ids. */
type SecurityJournalEmptyState = Readonly<Record<string, never>>;

interface SecurityJournalApiKeyRevokedState {
  readonly apiKeyId: string;
}

interface SecurityJournalApiKeyRotatedState {
  readonly apiKeyId: string;
  readonly replacementId: string;
}

interface SecurityJournalMembershipRoleState {
  readonly role: SecurityJournalRole;
}

interface SecurityJournalMembershipRoleChangeState {
  readonly fromRole: SecurityJournalRole;
  readonly toRole: SecurityJournalRole;
}

interface SecurityJournalMembershipOwnershipState {
  readonly previousOwnerId: string;
  readonly newOwnerId: string;
}

interface SecurityJournalIdentityConfigState {
  readonly issuer: string;
  readonly jwksUrl: string | null;
  readonly publicKeysJwks: {
    readonly keys: readonly { readonly [member: string]: unknown }[];
  } | null;
  readonly allowedAlgorithms: readonly ('RS256' | 'ES256')[];
  readonly maxAssertionTtlSeconds: number;
  readonly status: 'active' | 'disabled';
  readonly revision: string;
  readonly jwksCacheVersion: string;
}

interface SecurityJournalIssuerReleasedState {
  readonly issuer: string;
  readonly revision: string;
  readonly jwksCacheVersion: string;
}

interface SecurityJournalWritingEmbedOriginState {
  readonly embedId: string;
  readonly environment: SecurityJournalEnvironment;
  readonly origin: string;
}

interface SecurityJournalUserClosureState {
  readonly reason: SecurityJournalClosureReason;
}

interface SecurityJournalEndUserErasureState {
  readonly endUserId: string;
  readonly operationId: string;
}

interface OrganizationSubject {
  readonly organizationId: string;
  readonly userAccountId?: never;
}

interface UserSubject {
  readonly organizationId?: never;
  readonly userAccountId: string;
}

interface MembershipSubject {
  readonly organizationId: string;
  readonly userAccountId: string;
}

export type SecurityJournalEntry =
  | (OrganizationSubject & {
      readonly act: 'api_key.revoked';
      readonly state: SecurityJournalApiKeyRevokedState;
    })
  | (OrganizationSubject & {
      readonly act: 'api_key.rotated';
      readonly state: SecurityJournalApiKeyRotatedState;
    })
  | (MembershipSubject & {
      readonly act: 'membership.removed';
      readonly state: SecurityJournalMembershipRoleState;
    })
  | (MembershipSubject & {
      readonly act: 'membership.role_demoted';
      readonly state: SecurityJournalMembershipRoleChangeState;
    })
  | (OrganizationSubject & {
      readonly act: 'membership.ownership_transferred';
      readonly state: SecurityJournalMembershipOwnershipState;
    })
  | (OrganizationSubject & {
      readonly act: 'organization.suspended';
      readonly state: SecurityJournalEmptyState;
    })
  | (OrganizationSubject & {
      readonly act: 'organization.restored';
      readonly state: SecurityJournalEmptyState;
    })
  | (OrganizationSubject & {
      readonly act: 'organization.identity_config_set';
      readonly state: SecurityJournalIdentityConfigState;
    })
  | (OrganizationSubject & {
      readonly act: 'organization.identity_issuer_released';
      readonly state: SecurityJournalIssuerReleasedState;
    })
  | (OrganizationSubject & {
      readonly act: 'writing_embed_origin.removed';
      readonly state: SecurityJournalWritingEmbedOriginState;
    })
  | (OrganizationSubject & {
      readonly act: 'writing_embed_origin.added';
      readonly state: SecurityJournalWritingEmbedOriginState;
    })
  | (UserSubject & {
      readonly act: 'password.reset';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'password.changed';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'mfa.factor_enabled';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'mfa.factor_removed';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'mfa.recovery_codes_regenerated';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'mfa.recovery_code_consumed';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'user.disabled';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'user.restored';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'user.verification_reopened';
      readonly state: SecurityJournalEmptyState;
    })
  | (UserSubject & {
      readonly act: 'user.closed';
      readonly state: SecurityJournalUserClosureState;
    })
  | (UserSubject & {
      readonly act: 'user.erasure_started';
      readonly state: SecurityJournalEmptyState;
    })
  | (MembershipSubject & {
      readonly act: 'membership.reactivated';
      readonly state: SecurityJournalMembershipRoleState;
    })
  | (MembershipSubject & {
      readonly act: 'membership.role_promoted';
      readonly state: SecurityJournalMembershipRoleChangeState;
    })
  | (OrganizationSubject & {
      readonly act: 'customer_end_user.erasure_started';
      readonly state: SecurityJournalEndUserErasureState;
    })
  | (OrganizationSubject & {
      readonly act: 'customer_end_user.erasure_abandoned';
      readonly state: SecurityJournalEndUserErasureState;
    });

type SecurityJournalTransaction = Pick<PrismaClient, 'raw' | 'execute'>;

const INSERT_SECURITY_JOURNAL_SQL = `
  INSERT INTO security_journal (
    id, act, organization_id, user_account_id, state
  ) VALUES ($1, $2, $3, $4, $5::jsonb)
`;

const nextSecurityJournalId = prefixedIdGenerator('sj_');

/**
 * Writes one Security journal entry through the caller's own transaction.
 *
 * `recorded_at` is left to the column's `clock_timestamp()` default, so it is
 * the database time taken after the subject row is locked. A failure here
 * fails the act: the journal insert is never caught.
 */
export async function recordSecurityJournalEntry(
  transaction: SecurityJournalTransaction,
  entry: SecurityJournalEntry,
): Promise<void> {
  await executeRaw(transaction, INSERT_SECURITY_JOURNAL_SQL, [
    nextSecurityJournalId(new Date()),
    entry.act,
    entry.organizationId ?? param(null, { codecId: 'pg/text@1' }),
    entry.userAccountId ?? param(null, { codecId: 'pg/text@1' }),
    JSON.stringify(entry.state),
  ]);
}

export interface SecurityJournalReplayMarker {
  readonly id: string;
  readonly entry: SecurityJournalEntry;
  /** The payload timestamp is kept as text so Postgres receives its microseconds. */
  readonly recordedAt: string;
}

const MARK_SECURITY_JOURNAL_ENTRY_SQL = `
  INSERT INTO security_journal (
    id, act, organization_id, user_account_id, recorded_at, state, shipped_at
  ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6::jsonb, clock_timestamp())
  ON CONFLICT DO NOTHING
`;

/** Inserts the original row as a shipped marker, using only INSERT privilege. */
export async function markSecurityJournalEntry(
  transaction: SecurityJournalTransaction,
  marker: SecurityJournalReplayMarker,
): Promise<boolean> {
  const changed = await executeRaw(
    transaction,
    MARK_SECURITY_JOURNAL_ENTRY_SQL,
    [
      marker.id,
      marker.entry.act,
      marker.entry.organizationId ?? param(null, { codecId: 'pg/text@1' }),
      marker.entry.userAccountId ?? param(null, { codecId: 'pg/text@1' }),
      marker.recordedAt,
      JSON.stringify(marker.entry.state),
    ],
  );
  return changed === 1;
}
