import {
  encodeCursor,
  tryDecodeCursor,
} from '@/common/http/pagination/cursor-codec';
import { isRecord } from '@/common/is-record';
import type {
  OrganizationAuditEventFilter,
  OrganizationAuditEventPosition,
} from '@/modules/identity/audit/application/organization-audit-event-read.port';

/** The shape migration 0011 constrains `organization_audit_events.id` to. */
const AUDIT_EVENT_ID = /^oae_[0-9A-HJKMNP-TV-Z]{26}$/;

interface AuditCursorPosition {
  readonly occurredAt: string;
  readonly id: string;
}

/**
 * The scope a cursor is minted against: the filters it was issued under plus
 * the Organization it belongs to. The Organization bound is what stops a
 * cursor minted for one Organization being accepted by another's path; without
 * it a client pages from the wrong position instead of receiving a 400.
 */
function auditScope(
  filter: OrganizationAuditEventFilter,
  organizationId: string,
): {
  readonly organizationId: string;
  readonly actions: readonly string[] | null;
  readonly outcome: string | null;
  readonly from: string | null;
  readonly to: string | null;
} {
  return {
    organizationId,
    actions: filter.actions === undefined ? null : [...filter.actions].sort(),
    outcome: filter.outcome ?? null,
    from: filter.from === undefined ? null : filter.from.toISOString(),
    to: filter.to === undefined ? null : filter.to.toISOString(),
  };
}

export function encodeAuditCursor(
  position: OrganizationAuditEventPosition,
  filter: OrganizationAuditEventFilter,
  organizationId: string,
): string {
  return encodeCursor(
    { occurredAt: position.occurredAt.toISOString(), id: position.id },
    auditScope(filter, organizationId),
  );
}

/**
 * Returns the position, or `undefined` for every way a cursor can be
 * unusable: malformed, a version this build does not know, or minted against a
 * different filter or Organization. All have the same recovery — drop it and
 * read from the start — so the caller answers them identically.
 */
export function decodeAuditCursor(
  raw: string,
  filter: OrganizationAuditEventFilter,
  organizationId: string,
): OrganizationAuditEventPosition | undefined {
  const current = tryDecodeCursor(
    raw,
    auditScope(filter, organizationId),
    isAuditPosition,
  );
  if (current.kind === 'ok') {
    const moment = new Date(current.position.occurredAt);
    if (Number.isNaN(moment.getTime())) {
      return undefined;
    }
    return { occurredAt: moment, id: current.position.id };
  }

  return undefined;
}

function isAuditPosition(value: unknown): value is AuditCursorPosition {
  if (!isRecord(value)) {
    return false;
  }

  const { occurredAt, id } = value;
  // The id reaches SQL; a value that is not an event id must stop here, not as
  // a database error.
  return (
    typeof occurredAt === 'string' &&
    typeof id === 'string' &&
    AUDIT_EVENT_ID.test(id)
  );
}
