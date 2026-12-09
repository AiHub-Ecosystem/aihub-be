import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  HandledOrganizationApiKey,
  OrganizationMembershipMutationResult,
  OrganizationMembershipRole,
  OrganizationMembershipStatus,
} from '@/modules/identity/membership/application/organization-membership.port';
import {
  invalidIdentityData,
  membershipRoleValue,
  membershipStatusValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';

export interface MutationMembershipRow {
  readonly organizationId: string;
  readonly userId: string;
  readonly username: string;
  readonly role: OrganizationMembershipRole;
  readonly status: OrganizationMembershipStatus;
}

export function notFound(): AppError {
  return new AppError({
    code: 'NOT_FOUND',
    message: 'Resource not found',
    retryable: false,
  });
}

export function ownerRequired(): AppError {
  return new AppError({
    code: 'ORGANIZATION_OWNER_REQUIRED',
    message: 'Organization must retain an owner',
    retryable: false,
  });
}

export function mapMutationMembershipRow(
  value: unknown,
): MutationMembershipRow | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const organizationId = stringValue(value, 'organization_id');
  const userId = stringValue(value, 'user_account_id');
  const username = stringValue(value, 'username');
  const role = membershipRoleValue(value, 'role');
  const status = membershipStatusValue(value, 'membership_status');

  if (
    organizationId === undefined ||
    userId === undefined ||
    username === undefined ||
    role === undefined ||
    status === undefined
  ) {
    return undefined;
  }

  return { organizationId, userId, username, role, status };
}

export function ownerCount(value: unknown): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const raw = value['owner_count'];
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string' && /^[0-9]+$/.test(raw)) {
    return Number(raw);
  }
  return undefined;
}

export function mutationResult(
  target: MutationMembershipRow,
  role: OrganizationMembershipRole = target.role,
  status: OrganizationMembershipStatus = target.status,
  handledApiKeys?: readonly HandledOrganizationApiKey[],
): OrganizationMembershipMutationResult {
  return {
    organizationId: target.organizationId,
    username: target.username,
    role,
    status,
    ...(handledApiKeys === undefined ? {} : { handledApiKeys }),
  };
}

/**
 * Maps the handled-key rows the mutation read. A malformed row is store
 * corruption, not an empty list: the mutation fails rather than reporting
 * fewer keys than the member holds.
 */
export function mapHandledApiKeys(
  rows: readonly unknown[],
): HandledOrganizationApiKey[] {
  return rows.map((row) => {
    if (!isRecord(row)) throw invalidIdentityData();
    const id = stringValue(row, 'id');
    const name = stringValue(row, 'name');
    const keyPrefix = stringValue(row, 'key_prefix');
    if (id === undefined || name === undefined || keyPrefix === undefined) {
      throw invalidIdentityData();
    }
    return { id, name, keyPrefix };
  });
}

export function mapUpdatedMembership(value: unknown): {
  readonly role: OrganizationMembershipRole;
  readonly status: OrganizationMembershipStatus;
} {
  const role = isRecord(value) ? membershipRoleValue(value, 'role') : undefined;
  const status = isRecord(value)
    ? membershipStatusValue(value, 'membership_status')
    : undefined;
  if (role === undefined || status === undefined) {
    throw invalidIdentityData();
  }
  return { role, status };
}
