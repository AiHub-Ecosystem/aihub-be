import { invalidRequest } from '@/common/errors/invalid-request';
import { parseUtcTimestamp } from '@/common/time/parse-utc-timestamp';
import {
  DEFAULT_ORGANIZATION_AUDIT_PAGE_SIZE,
  MAX_ORGANIZATION_AUDIT_ACTION_FILTERS,
  MAX_ORGANIZATION_AUDIT_PAGE_SIZE,
  ORGANIZATION_AUDIT_ACTIONS,
  ORGANIZATION_AUDIT_OUTCOMES,
  type OrganizationAuditEventQuery,
} from '@/contracts/organization/audit-event';
import type {
  OrganizationAuditEventFilter,
  OrganizationAuditEventPosition,
} from '@/modules/identity/audit/application/organization-audit-event-read.port';

import { decodeAuditCursor } from './audit-cursor';

export interface OrganizationAuditQuery {
  readonly filter: OrganizationAuditEventFilter;
  readonly after?: OrganizationAuditEventPosition;
  readonly limit: number;
}

/**
 * A repeated key arrives as an array and a single one as a string, because the
 * default query parser reflects arity rather than declared shape. Both are the
 * same filter with one or many values.
 */
function parseActions(
  value: OrganizationAuditEventQuery['action'],
): OrganizationAuditEventFilter['actions'] | undefined {
  if (value === undefined) {
    return undefined;
  }

  const raw = Array.isArray(value) ? value : [value];
  if (raw.length === 0) {
    return undefined;
  }
  if (raw.length > MAX_ORGANIZATION_AUDIT_ACTION_FILTERS) {
    throw invalidRequest();
  }

  const actions = new Set<(typeof ORGANIZATION_AUDIT_ACTIONS)[number]>();
  for (const entry of raw) {
    const found = ORGANIZATION_AUDIT_ACTIONS.find((action) => action === entry);
    if (found === undefined) {
      // An unknown action is a typo, not an empty filter: answering with an
      // empty page would read as "nothing happened".
      throw invalidRequest();
    }
    actions.add(found);
  }

  return [...actions].sort();
}

function parseOutcome(
  value: OrganizationAuditEventQuery['outcome'],
): OrganizationAuditEventFilter['outcome'] | undefined {
  if (value === undefined) {
    return undefined;
  }

  const outcome = ORGANIZATION_AUDIT_OUTCOMES.find((known) => known === value);
  if (outcome === undefined) {
    throw invalidRequest();
  }
  return outcome;
}

function parseBound(
  value: OrganizationAuditEventQuery['from'],
): Date | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw invalidRequest();
  }

  const parsed = parseUtcTimestamp(value);
  if (parsed === undefined) {
    throw invalidRequest();
  }
  return parsed;
}

/**
 * Out of range is refused rather than clamped. A silently reduced page is
 * indistinguishable from the end of the trail, which is the one thing an audit
 * read must never blur.
 */
function parseLimit(value: OrganizationAuditEventQuery['limit']): number {
  if (value === undefined) {
    return DEFAULT_ORGANIZATION_AUDIT_PAGE_SIZE;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw invalidRequest();
  }

  const limit = Number.parseInt(value, 10);
  if (limit < 1 || limit > MAX_ORGANIZATION_AUDIT_PAGE_SIZE) {
    throw invalidRequest();
  }
  return limit;
}

export function parseOrganizationAuditQuery(
  query: OrganizationAuditEventQuery,
  organizationId: string,
): OrganizationAuditQuery {
  const actions = parseActions(query.action);
  const outcome = parseOutcome(query.outcome);
  const from = parseBound(query.from);
  const to = parseBound(query.to);

  if (
    from !== undefined &&
    to !== undefined &&
    from.getTime() >= to.getTime()
  ) {
    throw invalidRequest();
  }

  const filter: OrganizationAuditEventFilter = {
    ...(actions === undefined ? {} : { actions }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  };

  const limit = parseLimit(query.limit);

  if (query.cursor === undefined) {
    return { filter, limit };
  }
  if (typeof query.cursor !== 'string') {
    throw invalidRequest();
  }

  const after = decodeAuditCursor(query.cursor, filter, organizationId);
  if (after === undefined) {
    throw invalidRequest();
  }

  return { filter, after, limit };
}
