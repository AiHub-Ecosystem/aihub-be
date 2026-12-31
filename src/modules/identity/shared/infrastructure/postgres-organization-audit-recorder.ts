import type { PrismaTransactionClient } from '@/modules/persistence/persistence.module';

import type { OrganizationAuditDraft } from '@/modules/identity/audit/public/organization-audit-event';
import type {
  OrganizationAuditRecorderPort,
  OrganizationAuditStampInput,
} from '@/modules/identity/shared/application/organization-audit-recorder.port';
import { findActiveAccountId } from './active-account';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from './organization-audit-event.store';

export class PostgresOrganizationAuditRecorder
  implements OrganizationAuditRecorderPort
{
  stamp(
    input: {
      readonly context: { readonly requestId: string };
      readonly organizationId: string;
    },
    actorUserAccountId: string,
    occurredAt: Date,
    actorSource?: OrganizationAuditStampInput['actorSource'],
    securityJournal?: OrganizationAuditStampInput['securityJournal'],
  ): OrganizationAuditStampInput {
    return auditStamp(
      input,
      actorUserAccountId,
      occurredAt,
      actorSource,
      securityJournal,
    );
  }

  async record(
    transaction: unknown,
    stamp: OrganizationAuditStampInput,
    draft: OrganizationAuditDraft,
  ): Promise<void> {
    await recordOrganizationAuditEvent(
      transaction as PrismaTransactionClient,
      stamp,
      draft,
    );
  }

  async findActiveAccountId(
    transaction: unknown,
    username: string,
  ): Promise<string | undefined> {
    return findActiveAccountId(
      transaction as Parameters<typeof findActiveAccountId>[0],
      username,
    );
  }
}
