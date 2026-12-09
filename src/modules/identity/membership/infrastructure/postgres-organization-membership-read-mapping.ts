import { isRecord } from '@/common/is-record';
import type {
  ListedOrganizationMember,
  OrganizationMembershipListResult,
} from '@/modules/identity/membership/application/organization-membership-list.port';
import type {
  OrganizationMembershipRecord,
  OrganizationMembershipRole,
  OrganizationMembershipStatus,
  OrganizationRosterOrganization,
} from '@/modules/identity/membership/application/organization-membership.port';
import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';
import {
  invalidIdentityData,
  membershipRoleValue,
  membershipStatusValue,
  organizationStatusValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';

export function mapMembershipRecord(
  value: unknown,
): OrganizationMembershipRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const organizationId = stringValue(value, 'organization_id');
  const userId = stringValue(value, 'user_account_id');
  const organizationStatus = organizationStatusValue(
    value,
    'organization_status',
  );
  const role = membershipRoleValue(value, 'role');
  const status = membershipStatusValue(value, 'membership_status');
  const username =
    value['username'] === undefined || value['username'] === null
      ? undefined
      : stringValue(value, 'username');

  if (
    organizationId === undefined ||
    userId === undefined ||
    organizationStatus === undefined ||
    role === undefined ||
    status === undefined ||
    (value['username'] !== undefined &&
      value['username'] !== null &&
      username === undefined)
  ) {
    return undefined;
  }

  return {
    organizationId,
    userId,
    organizationStatus,
    role,
    status,
    ...(username === undefined ? {} : { username }),
  };
}

interface RosterRow {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly organizationStatus: OrganizationStatus;
  readonly organizationEntitlements: readonly string[];
  readonly identityConfigured: boolean;
  readonly callerRole: OrganizationMembershipRole;
  readonly memberCount: number;
  readonly memberUsername: string;
  readonly memberRole: OrganizationMembershipRole;
}
function mapRosterRow(value: unknown): RosterRow | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const organizationId = stringValue(value, 'organization_id');
  const organizationName = stringValue(value, 'organization_name');
  const organizationStatus = organizationStatusValue(
    value,
    'organization_status',
  );
  const organizationEntitlements = value['organization_entitlements'];
  const identityConfigStatus = value['identity_config_status'];
  const identityConfigured = identityConfigStatus === 'active';
  const callerRole = membershipRoleValue(value, 'caller_role');
  const memberCount = value['member_count'];
  const memberUsername = stringValue(value, 'member_username');
  const memberRole = membershipRoleValue(value, 'member_role');

  if (
    organizationId === undefined ||
    organizationName === undefined ||
    organizationStatus === undefined ||
    !Array.isArray(organizationEntitlements) ||
    !organizationEntitlements.every(
      (entitlement) =>
        typeof entitlement === 'string' && entitlement.length > 0,
    ) ||
    (identityConfigStatus !== null &&
      identityConfigStatus !== 'active' &&
      identityConfigStatus !== 'disabled') ||
    callerRole === undefined ||
    typeof memberCount !== 'number' ||
    !Number.isInteger(memberCount) ||
    memberCount < 1 ||
    memberUsername === undefined ||
    memberRole === undefined
  ) {
    return undefined;
  }

  return {
    organizationId,
    organizationName,
    organizationStatus,
    organizationEntitlements,
    identityConfigured,
    callerRole,
    memberCount,
    memberUsername,
    memberRole,
  };
}

export function groupRosterRows(
  rows: readonly unknown[],
): readonly OrganizationRosterOrganization[] {
  const organizations = new Map<
    string,
    {
      readonly organizationId: string;
      readonly name: string;
      readonly status: OrganizationStatus;
      readonly entitlements: readonly string[];
      readonly identityConfigured: boolean;
      readonly membershipRole: OrganizationMembershipRole;
      readonly memberCount: number;
      readonly members: OrganizationRosterOrganization['members'][number][];
    }
  >();

  for (const rawRow of rows) {
    const row = mapRosterRow(rawRow);
    if (row === undefined) {
      throw invalidIdentityData();
    }

    const existing = organizations.get(row.organizationId);
    if (existing === undefined) {
      organizations.set(row.organizationId, {
        organizationId: row.organizationId,
        name: row.organizationName,
        status: row.organizationStatus,
        entitlements: row.organizationEntitlements,
        identityConfigured: row.identityConfigured,
        membershipRole: row.callerRole,
        memberCount: row.memberCount,
        members: [{ username: row.memberUsername, role: row.memberRole }],
      });
      continue;
    }

    if (
      existing.name !== row.organizationName ||
      existing.status !== row.organizationStatus ||
      existing.entitlements.length !== row.organizationEntitlements.length ||
      existing.entitlements.some(
        (entitlement, index) =>
          entitlement !== row.organizationEntitlements[index],
      ) ||
      existing.membershipRole !== row.callerRole ||
      existing.memberCount !== row.memberCount ||
      existing.identityConfigured !== row.identityConfigured
    ) {
      throw invalidIdentityData();
    }

    existing.members.push({
      username: row.memberUsername,
      role: row.memberRole,
    });
  }

  return [...organizations.values()];
}

export function mapOrganizationMembershipListRows(
  rows: readonly unknown[],
  requestedStatus: OrganizationMembershipStatus,
): OrganizationMembershipListResult {
  if (rows.length === 0) {
    throw invalidIdentityData();
  }

  const first = rows[0];
  if (!isRecord(first) || typeof first['authorized'] !== 'boolean') {
    throw invalidIdentityData();
  }

  const authorized = first['authorized'];
  const members: ListedOrganizationMember[] = [];
  let emptyProjectionCount = 0;

  for (const value of rows) {
    if (!isRecord(value) || value['authorized'] !== authorized) {
      throw invalidIdentityData();
    }

    if (
      value['member_username'] === null &&
      value['member_role'] === null &&
      value['member_status'] === null
    ) {
      emptyProjectionCount += 1;
      continue;
    }

    const username = stringValue(value, 'member_username');
    const role = membershipRoleValue(value, 'member_role');
    const status = membershipStatusValue(value, 'member_status');
    if (
      username === undefined ||
      role === undefined ||
      status !== requestedStatus
    ) {
      throw invalidIdentityData();
    }

    members.push({ username, role, status });
  }

  if (
    emptyProjectionCount > 1 ||
    (emptyProjectionCount === 1 && members.length !== 0)
  ) {
    throw invalidIdentityData();
  }
  if (!authorized) {
    if (rows.length !== 1 || emptyProjectionCount !== 1) {
      throw invalidIdentityData();
    }
    return { kind: 'denied' };
  }

  return { kind: 'authorized', members };
}
