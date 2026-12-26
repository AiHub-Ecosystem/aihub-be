import { internalError } from '@/common/errors/app-error';
import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';
import { isEndUserId } from '@/modules/identity/public/end-user-id';
import { PUBLIC_JWK_PROJECTION_MEMBERS } from '@/modules/identity/public/operator-identity-config';
import type { SecurityJournalEntry } from '@/modules/persistence/persistence.module';
import { isValidWritingEmbedOrigin } from '@/modules/writing/grading/application/writing-embed-config.port';
import type { SecurityJournalPayloadRecord } from './security-journal-reapply-types';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MAX_ID_LENGTH = 256;
const ROLE = new Set(['owner', 'admin', 'member']);
const ALGORITHM = new Set(['RS256', 'ES256']);
const JWK_MEMBERS = new Set<string>(PUBLIC_JWK_PROJECTION_MEMBERS);

function refuse(line: number, reason: string): never {
  throw internalError(`security journal line ${line}: ${reason}`);
}

function object(
  value: unknown,
  line: number,
  reason: string,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    refuse(line, reason);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  line: number,
): void {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  if (
    actual.length !== sorted.length ||
    actual.some((key, index) => key !== sorted[index])
  ) {
    refuse(line, 'unexpected_members');
  }
}

function text(value: unknown, line: number, reason: string): string {
  if (typeof value !== 'string' || value.length === 0) refuse(line, reason);
  return value;
}

function id(value: unknown, prefix: string, line: number): string {
  const result = text(value, line, 'invalid_id');
  if (
    !result.startsWith(prefix) ||
    result.length > MAX_ID_LENGTH ||
    !SAFE_ID.test(result.slice(prefix.length))
  ) {
    refuse(line, 'invalid_id');
  }
  return result;
}

function endUserId(value: unknown, line: number): string {
  if (!isEndUserId(value)) refuse(line, 'invalid_end_user_id');
  return value;
}

function nullableId(
  value: unknown,
  prefix: string,
  line: number,
): string | null {
  return value === null ? null : id(value, prefix, line);
}

function role(value: unknown, line: number): OrganizationMembershipRole {
  if (typeof value !== 'string' || !ROLE.has(value))
    refuse(line, 'invalid_role');
  return value as OrganizationMembershipRole;
}

function recordedAt(value: unknown, line: number): string {
  const result = text(value, line, 'invalid_recorded_at');
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{6})Z$/.exec(result);
  if (match === null) refuse(line, 'invalid_recorded_at');
  const parsed = Date.parse(`${match[1]}.${(match[2] ?? '').slice(0, 3)}Z`);
  if (
    !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().slice(0, 19) !== match[1]
  ) {
    refuse(line, 'invalid_recorded_at');
  }
  return result;
}

function validateJwks(
  value: unknown,
  line: number,
): { readonly keys: readonly { readonly [member: string]: unknown }[] } | null {
  if (value === null) return null;
  const jwks = object(value, line, 'invalid_jwks');
  exactKeys(jwks, ['keys'], line);
  if (!Array.isArray(jwks['keys'])) refuse(line, 'invalid_jwks');
  for (const item of jwks['keys']) {
    const key = object(item, line, 'invalid_jwk');
    if (Object.keys(key).some((member) => !JWK_MEMBERS.has(member))) {
      refuse(line, 'invalid_jwk_member');
    }
    for (const [member, memberValue] of Object.entries(key)) {
      if (member === 'key_ops') {
        if (
          !Array.isArray(memberValue) ||
          memberValue.some((op) => typeof op !== 'string')
        ) {
          refuse(line, 'invalid_jwk_member');
        }
      } else if (typeof memberValue !== 'string') {
        refuse(line, 'invalid_jwk_member');
      }
    }
  }
  return jwks as {
    readonly keys: readonly { readonly [member: string]: unknown }[];
  };
}

function parseEntry(
  raw: Record<string, unknown>,
  line: number,
): SecurityJournalEntry {
  const act = text(raw['act'], line, 'unknown_act');
  const organizationId = nullableId(raw['organization_id'], 'org_', line);
  const userAccountId = nullableId(raw['user_account_id'], 'usr_', line);
  const state = object(raw['state'], line, 'invalid_state');
  const org = (
    stateMembers: readonly string[],
  ): { readonly organizationId: string } => {
    if (organizationId === null || userAccountId !== null)
      refuse(line, 'invalid_subject_ids');
    exactKeys(state, stateMembers, line);
    return { organizationId };
  };
  const user = (
    stateMembers: readonly string[],
  ): { readonly userAccountId: string } => {
    if (organizationId !== null || userAccountId === null)
      refuse(line, 'invalid_subject_ids');
    exactKeys(state, stateMembers, line);
    return { userAccountId };
  };
  const membership = (
    stateMembers: readonly string[],
  ): { readonly organizationId: string; readonly userAccountId: string } => {
    if (organizationId === null || userAccountId === null)
      refuse(line, 'invalid_subject_ids');
    exactKeys(state, stateMembers, line);
    return { organizationId, userAccountId };
  };

  switch (act) {
    case 'api_key.revoked':
      return {
        ...org(['apiKeyId']),
        act,
        state: { apiKeyId: id(state['apiKeyId'], 'ak_', line) },
      };
    case 'api_key.rotated':
      return {
        ...org(['apiKeyId', 'replacementId']),
        act,
        state: {
          apiKeyId: id(state['apiKeyId'], 'ak_', line),
          replacementId: id(state['replacementId'], 'ak_', line),
        },
      };
    case 'membership.removed':
      return {
        ...membership(['role']),
        act,
        state: { role: role(state['role'], line) },
      };
    case 'membership.reactivated':
      return {
        ...membership(['role']),
        act,
        state: { role: role(state['role'], line) },
      };
    case 'membership.role_demoted':
    case 'membership.role_promoted':
      return {
        ...membership(['fromRole', 'toRole']),
        act,
        state: {
          fromRole: role(state['fromRole'], line),
          toRole: role(state['toRole'], line),
        },
      };
    case 'membership.ownership_transferred':
      return {
        ...org(['previousOwnerId', 'newOwnerId']),
        act,
        state: {
          previousOwnerId: id(state['previousOwnerId'], 'usr_', line),
          newOwnerId: id(state['newOwnerId'], 'usr_', line),
        },
      };
    case 'organization.suspended':
    case 'organization.restored':
      return { ...org([]), act, state: {} };
    case 'organization.identity_config_set': {
      exactKeys(
        state,
        [
          'issuer',
          'jwksUrl',
          'publicKeysJwks',
          'allowedAlgorithms',
          'maxAssertionTtlSeconds',
          'status',
          'revision',
          'jwksCacheVersion',
        ],
        line,
      );
      const algorithms = state['allowedAlgorithms'];
      if (
        !Array.isArray(algorithms) ||
        algorithms.length === 0 ||
        algorithms.some(
          (value) => typeof value !== 'string' || !ALGORITHM.has(value),
        )
      )
        refuse(line, 'invalid_algorithm');
      const ttl = state['maxAssertionTtlSeconds'];
      if (
        typeof ttl !== 'number' ||
        !Number.isInteger(ttl) ||
        ttl < 1 ||
        ttl > 3600
      )
        refuse(line, 'invalid_ttl');
      const status = state['status'];
      if (status !== 'active' && status !== 'disabled')
        refuse(line, 'invalid_status');
      const jwksUrl = state['jwksUrl'];
      if (jwksUrl !== null && typeof jwksUrl !== 'string')
        refuse(line, 'invalid_jwks_url');
      const revision = text(state['revision'], line, 'invalid_revision');
      const jwksCacheVersion = text(
        state['jwksCacheVersion'],
        line,
        'invalid_jwks_cache_version',
      );
      if (!/^\d+$/.test(revision) || !/^\d+$/.test(jwksCacheVersion))
        refuse(line, 'invalid_version');
      return {
        ...org([
          'issuer',
          'jwksUrl',
          'publicKeysJwks',
          'allowedAlgorithms',
          'maxAssertionTtlSeconds',
          'status',
          'revision',
          'jwksCacheVersion',
        ]),
        act,
        state: {
          issuer: text(state['issuer'], line, 'invalid_issuer'),
          jwksUrl,
          publicKeysJwks: validateJwks(state['publicKeysJwks'], line),
          allowedAlgorithms: algorithms as ('RS256' | 'ES256')[],
          maxAssertionTtlSeconds: ttl,
          status,
          revision,
          jwksCacheVersion,
        },
      };
    }
    case 'organization.identity_issuer_released': {
      exactKeys(state, ['issuer', 'revision', 'jwksCacheVersion'], line);
      const revision = text(state['revision'], line, 'invalid_revision');
      const jwksCacheVersion = text(
        state['jwksCacheVersion'],
        line,
        'invalid_jwks_cache_version',
      );
      if (!/^\d+$/.test(revision) || !/^\d+$/.test(jwksCacheVersion))
        refuse(line, 'invalid_version');
      return {
        ...org(['issuer', 'revision', 'jwksCacheVersion']),
        act,
        state: {
          issuer: text(state['issuer'], line, 'invalid_issuer'),
          revision,
          jwksCacheVersion,
        },
      };
    }
    case 'writing_embed_origin.removed':
    case 'writing_embed_origin.added': {
      exactKeys(state, ['embedId', 'environment', 'origin'], line);
      const environment = state['environment'];
      if (environment !== 'production' && environment !== 'sandbox')
        refuse(line, 'invalid_environment');
      const origin = text(state['origin'], line, 'invalid_origin');
      if (!isValidWritingEmbedOrigin(origin, environment))
        refuse(line, 'invalid_origin');
      return {
        ...org(['embedId', 'environment', 'origin']),
        act,
        state: {
          embedId: id(state['embedId'], 'emb_', line),
          environment,
          origin,
        },
      };
    }
    case 'password.reset':
    case 'password.changed':
    case 'mfa.factor_enabled':
    case 'mfa.factor_removed':
    case 'mfa.recovery_codes_regenerated':
    case 'mfa.recovery_code_consumed':
    case 'user.disabled':
    case 'user.restored':
    case 'user.verification_reopened':
    case 'user.erasure_started':
      return { ...user([]), act, state: {} };
    case 'user.closed': {
      exactKeys(state, ['reason'], line);
      const reason = state['reason'];
      if (reason !== 'subject_request' && reason !== 'operator_decision')
        refuse(line, 'invalid_reason');
      return { ...user(['reason']), act, state: { reason } };
    }
    case 'customer_end_user.erasure_started':
    case 'customer_end_user.erasure_abandoned':
      return {
        ...org(['endUserId', 'operationId']),
        act,
        state: {
          endUserId: endUserId(state['endUserId'], line),
          operationId: id(state['operationId'], 'eue_', line),
        },
      };
  }
  refuse(line, 'unknown_act');
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function parseSecurityJournalPayload(
  input: string,
  expectedDatabase: 'aihub' | 'aihub_sandbox',
): readonly SecurityJournalPayloadRecord[] {
  if (input.length === 0)
    throw internalError('security journal input is empty');
  const unique = new Map<string, SecurityJournalPayloadRecord>();
  const lines = input.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  for (const [index, lineText] of lines.entries()) {
    const line = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(lineText);
    } catch {
      refuse(line, 'invalid_json');
    }
    const raw = object(parsed, line, 'invalid_object');
    exactKeys(
      raw,
      [
        'database',
        'id',
        'act',
        'organization_id',
        'user_account_id',
        'recorded_at',
        'state',
      ],
      line,
    );
    const database = raw['database'];
    if (database !== expectedDatabase) refuse(line, 'database_mismatch');
    if (database === 'aihub_sandbox' && raw['organization_id'] !== null)
      refuse(line, 'sandbox_organization_act');
    const record: SecurityJournalPayloadRecord = {
      database: database as 'aihub' | 'aihub_sandbox',
      id: id(raw['id'], 'sj_', line),
      recordedAt: recordedAt(raw['recorded_at'], line),
      entry: parseEntry(raw, line),
    };
    const previous = unique.get(record.id);
    if (previous !== undefined && stableJson(previous) !== stableJson(record)) {
      refuse(line, 'duplicate_id_conflict');
    }
    unique.set(record.id, record);
  }
  if (lines.length === 0)
    throw internalError('security journal input is empty');
  return [...unique.values()].sort(
    (left, right) =>
      left.recordedAt.localeCompare(right.recordedAt) ||
      left.id.localeCompare(right.id),
  );
}

export function securityJournalSinceBoundary(value: string): string {
  return new Date(new Date(value).getTime() - 3_600_000).toISOString();
}
