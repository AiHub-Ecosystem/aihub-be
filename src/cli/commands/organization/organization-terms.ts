import { createOperatorIdentityClient } from '@/cli/clients/operator/operator-identity-client';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { supportedOrganizationEntitlements } from '@/cli/shared/organization-entitlements';
import { purgeOrganizationKeyCache } from '@/cli/shared/purge-organization-key-cache';
import type {
  OrganizationTermsPort,
  SetOrganizationTermsInput,
  SetOrganizationTermsResult,
} from '@/modules/identity/organizations/application/organization-terms.port';
import { PostgresOrganizationTermsRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-terms.repository';
import type { OperatorRedisFailurePort } from '@/modules/identity/shared/application/operator-redis-failure.port';

export interface SetOrganizationTermsCliInput {
  readonly databaseUrl: string;
  readonly redisUrl?: string | undefined;
  readonly organizationId: string;
  readonly actorUsername: string;
  readonly terms: SetOrganizationTermsInput['terms'];
  readonly repository?: OrganizationTermsPort;
  readonly purge?: (hashes: readonly string[]) => Promise<void>;
  readonly recordRedisFailure?: OperatorRedisFailurePort['recordFailure'];
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type SetOrganizationTermsCliOutcome =
  | SetOrganizationTermsResult['kind']
  | 'entitlement_invalid'
  | 'terms_missing';

type TermValue = Extract<
  SetOrganizationTermsResult,
  { kind: 'changed' }
>['changes'][number]['from'];

function describeValue(value: TermValue): string {
  if (value === null) return 'none';
  return typeof value === 'object' ? value.join(',') || '-' : String(value);
}

/**
 * Changes an Organization's commercial terms as an operator (#146). The audit
 * event names the changed terms only, so the values it replaced are printed
 * here for the operator's own record.
 */
export async function runSetOrganizationTermsCommand(
  input: SetOrganizationTermsCliInput,
): Promise<SetOrganizationTermsCliOutcome> {
  const emit = input.emit ?? console.log;
  if (Object.keys(input.terms).length === 0) {
    emit('Name at least one term to change; nothing was written.');
    return 'terms_missing';
  }
  const supported = supportedOrganizationEntitlements();
  const unknown = (input.terms.entitlements ?? []).filter(
    (entitlement) => !supported.includes(entitlement),
  );
  if (unknown.length > 0) {
    emit(
      `Unknown entitlement ${unknown.join(', ')}; supported: ${supported.join(', ')}.`,
    );
    return 'entitlement_invalid';
  }

  const repository =
    input.repository ??
    new PostgresOrganizationTermsRepository(
      await createOperatorIdentityClient(input.databaseUrl),
    );
  const { result, context } = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.setTerms({
        organizationId: input.organizationId,
        actorUsername: input.actorUsername,
        terms: input.terms,
        requestId,
        occurredAt,
      }),
  );
  switch (result.kind) {
    case 'organization_not_found':
      emit(`Organization ${input.organizationId} was not found.`);
      return result.kind;
    case 'actor_invalid':
      emit(`${input.actorUsername} is not an active AIHUB User Account.`);
      return result.kind;
    case 'unchanged':
      emit(
        `${input.organizationId} already holds these terms; nothing was recorded.`,
      );
      break;
    case 'changed':
      for (const { term, from, to } of result.changes) {
        emit(`${term}: ${describeValue(from)} -> ${describeValue(to)}`);
      }
      emit(
        `Changed the terms of ${input.organizationId}; recorded as ${context.requestId}.`,
      );
  }
  await purgeOrganizationKeyCache({
    databaseUrl: input.databaseUrl,
    redisUrl: input.redisUrl,
    keyHashes: result.keyHashes,
    emit,
    purge: input.purge,
    recordRedisFailure: input.recordRedisFailure,
  });
  return result.kind;
}
