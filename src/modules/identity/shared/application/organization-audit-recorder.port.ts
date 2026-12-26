import type {
  OrganizationAuditDraft,
  OrganizationAuditStamp,
  OrganizationAuditWriteActorSource,
} from '@/modules/identity/audit/public/organization-audit-event';

export type OrganizationAuditStampInput = Omit<OrganizationAuditStamp, 'id'>;

/**
 * The audit writer other modules record through inside their own
 * transactions (#2412). The stamp, the recording, and the operator actor
 * lookup are Identity-owned mechanics; callers pass their transaction
 * opaquely and keep ownership of the tables they write.
 */
export interface OrganizationAuditRecorderPort {
  stamp(
    input: {
      readonly context: { readonly requestId: string };
      readonly organizationId: string;
    },
    actorUserAccountId: string,
    occurredAt: Date,
    actorSource?: OrganizationAuditWriteActorSource,
    securityJournal?: OrganizationAuditStamp['securityJournal'],
  ): OrganizationAuditStampInput;
  record(
    transaction: unknown,
    stamp: OrganizationAuditStampInput,
    draft: OrganizationAuditDraft,
  ): Promise<void>;
  findActiveAccountId(
    transaction: unknown,
    username: string,
  ): Promise<string | undefined>;
}

export const ORGANIZATION_AUDIT_RECORDER = Symbol(
  'ORGANIZATION_AUDIT_RECORDER',
);
