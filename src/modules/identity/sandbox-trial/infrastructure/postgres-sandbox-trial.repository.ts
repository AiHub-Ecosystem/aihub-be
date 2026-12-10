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
          await tx.$executeRawUnsafe(
            "SELECT pg_advisory_xact_lock(hashtextextended('aihub-sandbox-trial-issuance', 0))",
          );
          const [organization] = await identityRows(tx, LOCK_ORGANIZATION_SQL, [
            input.organizationId,
          ]);
          const times = await tx.$queryRaw<
            { now: Date }[]
          >`SELECT clock_timestamp() AS now`;
          const now = times[0]?.now;
          if (now === undefined) throw invalidIdentityData();
          if (!sandboxTrialApprovedForMonth(input.approvedMonth, now)) {
            return { kind: 'not_approved' } as const;
          }
          const activeConfiguration = await tx.organizationIdentityConfig.count(
            {
              where: { organizationId: input.organizationId, status: 'active' },
            },
          );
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
          const callerCount = await tx.apiKey.count({
            where: {
              trialCallerGroup: input.callerGroupHash,
              createdAt: { gt: callerStart },
            },
          });
          const monthCount = await tx.apiKey.count({
            where: {
              trialUserId: { not: null },
              createdAt: { gte: monthStart },
            },
          });
          const limit = sandboxTrialIssuanceLimit(callerCount, monthCount);
          if (limit !== undefined) return { kind: limit } as const;

          const grant = createSandboxTrialGrant(now);
          await tx.apiKey.create({
            data: {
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
            },
            select: { id: true },
          });
          return { kind: 'issued', grant } as const;
        },
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  }
}
