import { SANDBOX_TRIAL_SCOPE } from '@/modules/identity/api-keys/public/organization-api-key';
import {
  type SandboxTrialIssuanceOutcome,
  type SandboxTrialRecordPort,
} from '@/modules/identity/sandbox-trial/application/issue-sandbox-trial';
import {
  createSandboxTrialGrant,
  sandboxTrialApprovedForMonth,
  sandboxTrialIssuanceLimit,
  sandboxTrialIssuanceWindows,
  trialOrganizationEligible,
} from '@/modules/identity/sandbox-trial/application/sandbox-trial-policy';
import {
  identityStoreUnavailable,
  invalidIdentityData,
  stringArrayValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import { LOCK_ORGANIZATION_SQL } from '@/modules/identity/shared/infrastructure/organization-api-key-attribution';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import {
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

export class PostgresSandboxTrialRepository implements SandboxTrialRecordPort {
  constructor(private readonly client: IdentityRepositoryClient) {}

  async issue(
    input: Parameters<SandboxTrialRecordPort['issue']>[0],
  ): Promise<SandboxTrialIssuanceOutcome> {
    try {
      return await identityTransaction(
        this.client,
        input.organizationId,
        async (tx) => {
          // One lock covers both windows, even if the configured Organization changes.
          await executeRaw(
            tx,
            "SELECT pg_advisory_xact_lock(hashtextextended('aihub-sandbox-trial-issuance', 0))",
            [],
          );
          const [organization] = await identityRows(
            tx,
            LOCK_ORGANIZATION_SQL,
            [input.organizationId],
            {
              id: 'pg/text@1',
              status: 'pg/text@1',
              entitlements: 'pg/jsonb@1',
            },
          );
          const times = await queryRawRows<{ now: Date }>(
            tx,
            'SELECT clock_timestamp() AS now',
            [],
            { now: 'pg/timestamptz-date@1' },
          );
          const now = times[0]?.now;
          if (now === undefined) throw invalidIdentityData();
          if (!sandboxTrialApprovedForMonth(input.approvedMonth, now)) {
            return { kind: 'not_approved' } as const;
          }
          const activeConfiguration =
            await tx.orm.public.OrganizationIdentityConfig.where({
              organizationId: input.organizationId,
              status: 'active',
            })
              .aggregate((aggregate) => ({ count: aggregate.count() }))
              .then(({ count }) => count);
          if (
            !trialOrganizationEligible(
              organization === undefined
                ? undefined
                : {
                    status: stringValue(organization, 'status') ?? '',
                    entitlements:
                      stringArrayValue(organization, 'entitlements') ?? [],
                  },
              activeConfiguration > 0,
            )
          ) {
            return { kind: 'organization_ineligible' } as const;
          }

          const { callerStart, monthStart } = sandboxTrialIssuanceWindows(now);
          const { count: callerCount } = await tx.orm.public.ApiKey.where(
            (key, { fns }) =>
              fns.and(
                key.trialCallerGroup.eq(input.callerGroupHash),
                key.createdAt.gt(callerStart),
              ),
          ).aggregate((aggregate) => ({ count: aggregate.count() }));
          const { count: monthCount } = await tx.orm.public.ApiKey.where(
            (key, { fns }) =>
              fns.and(
                key.trialUserId.isNotNull(),
                key.createdAt.gte(monthStart),
              ),
          ).aggregate((aggregate) => ({ count: aggregate.count() }));
          const limit = sandboxTrialIssuanceLimit(callerCount, monthCount);
          if (limit !== undefined) return { kind: limit } as const;

          const grant = createSandboxTrialGrant(now);
          await tx.orm.public.ApiKey.create({
            id: grant.key.id,
            organizationId: input.organizationId,
            keyHash: Buffer.from(grant.key.hash, 'hex'),
            keyPrefix: grant.key.prefix,
            name: 'Sandbox trial',
            scopes: [SANDBOX_TRIAL_SCOPE],
            allowedEnvironments: ['sandbox'],
            internal: true,
            trialUserId: grant.userId,
            trialCallerGroup: input.callerGroupHash,
            createdAt: now,
            expiresAt: grant.expiresAt,
          });
          return { kind: 'issued', grant } as const;
        },
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  }
}
