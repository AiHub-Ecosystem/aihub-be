import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  OrganizationTermsPort,
  SetOrganizationTermsInput,
  SetOrganizationTermsResult,
} from '@/modules/identity/organizations/application/organization-terms.port';
import {
  type OrganizationTerms,
  type OrganizationTermsRequest,
  organizationTermChanges,
} from '@/modules/identity/organizations/domain/organization-terms';
import { findActiveAccountId } from '@/modules/identity/shared/infrastructure/active-account';
import {
  booleanValue,
  identityStoreUnavailable,
  invalidIdentityData,
  nullableNonNegativeIntegerValue,
  positiveIntegerValue,
  stringArrayValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import { organizationKeyHashes } from '@/modules/identity/shared/infrastructure/organization-key-hashes';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

const LOCK_ORGANIZATION_TERMS_SQL = `
  SELECT name, to_jsonb(entitlements) AS entitlements,
         rate_limit_rpm AS "rateLimitRpm",
         max_concurrent AS "maxConcurrent",
         monthly_request_quota AS "monthlyRequestQuota",
         hard_stop_on_quota AS "hardStopOnQuota"
  FROM organizations WHERE id = $1 FOR UPDATE
`;

function organizationTerms(row: Record<string, unknown>): OrganizationTerms {
  const entitlements = stringArrayValue(row, 'entitlements');
  const rateLimitRpm = positiveIntegerValue(row, 'rateLimitRpm');
  const maxConcurrent = positiveIntegerValue(row, 'maxConcurrent');
  const monthlyRequestQuota = nullableNonNegativeIntegerValue(
    row,
    'monthlyRequestQuota',
  );
  const hardStopOnQuota = booleanValue(row, 'hardStopOnQuota');
  if (
    entitlements === undefined ||
    rateLimitRpm === undefined ||
    maxConcurrent === undefined ||
    monthlyRequestQuota === undefined ||
    hardStopOnQuota === undefined
  ) {
    throw invalidIdentityData();
  }
  return {
    entitlements,
    rateLimitRpm,
    maxConcurrent,
    monthlyRequestQuota,
    hardStopOnQuota,
  };
}

function termColumns({ entitlements, ...scalars }: OrganizationTermsRequest) {
  return {
    ...scalars,
    ...(entitlements === undefined
      ? {}
      : { entitlements: [...new Set(entitlements)] }),
  };
}

/** Changes an Organization's commercial terms as an operator (ADR-0044, #146). */
export class PostgresOrganizationTermsRepository
  implements OrganizationTermsPort
{
  constructor(
    private readonly client: IdentityRepositoryClient & {
      close(): Promise<void>;
    },
  ) {}

  async setTerms(
    input: SetOrganizationTermsInput,
  ): Promise<SetOrganizationTermsResult> {
    const { organizationId } = input;
    try {
      return await identityTransaction(
        this.client,
        organizationId,
        async (transaction): Promise<SetOrganizationTermsResult> => {
          const actorId = await findActiveAccountId(
            transaction,
            input.actorUsername,
          );
          if (actorId === undefined) return { kind: 'actor_invalid' };

          const [row] = await identityRows(
            transaction,
            LOCK_ORGANIZATION_TERMS_SQL,
            [organizationId],
            {
              name: 'pg/text@1',
              entitlements: 'pg/jsonb@1',
              rateLimitRpm: 'pg/int4@1',
              maxConcurrent: 'pg/int4@1',
              monthlyRequestQuota: { codecId: 'pg/int4@1', nullable: true },
              hardStopOnQuota: 'pg/bool@1',
            },
          );
          if (!isRecord(row)) return { kind: 'organization_not_found' };
          const name = stringValue(row, 'name');
          if (name === undefined) throw invalidIdentityData();

          const changes = organizationTermChanges(
            organizationTerms(row),
            input.terms,
          );
          const keyHashes = await organizationKeyHashes(
            transaction,
            organizationId,
          );
          if (changes.length === 0) return { kind: 'unchanged', keyHashes };

          await transaction.orm.public.Organization.where({
            id: organizationId,
          }).updateFirst(termColumns(input.terms));
          await recordOrganizationAuditEvent(
            transaction,
            auditStamp(
              { context: { requestId: input.requestId }, organizationId },
              actorId,
              input.occurredAt,
              'self_declared_operator',
            ),
            {
              action: 'organization.terms_changed',
              organizationId,
              name,
              terms: changes.map((change) => change.term),
            },
          );
          return { kind: 'changed', changes, keyHashes };
        },
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw identityStoreUnavailable(error);
    }
  }

  async close(): Promise<void> {
    return this.client.close();
  }
}
