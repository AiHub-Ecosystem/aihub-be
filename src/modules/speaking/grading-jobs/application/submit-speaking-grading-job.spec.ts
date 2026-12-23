import type { AuthenticatedApiKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  ASSET_ID,
  FakeAudioRepository,
  OWNER,
  REQUEST_BODY,
  speakingAsset,
} from '../../../../../test/support/speaking/speaking-grading-jobs.fixtures';
import { SubmitSpeakingGradingJob } from './submit-speaking-grading-job';

const NOW = new Date('2026-12-20T00:00:00.000Z');

function context() {
  return {
    requestId: 'req_01J00000000000000000000000',
    receivedAt: NOW,
    deadlineAt: new Date(NOW.getTime() + 10_000),
    operationTimeoutMs: 10_000,
    organizationId: OWNER.organizationId,
    apiKeyId: 'ak_test',
    environment: OWNER.environment,
    userId: OWNER.endUserId,
    identityMode: 'declared_id' as const,
    scopes: ['speaking.grade'],
    signal: new AbortController().signal,
  };
}

const authenticated: AuthenticatedApiKey = {
  organizationId: OWNER.organizationId,
  apiKeyId: 'ak_test',
  environment: OWNER.environment,
  scopes: ['speaking.grade'],
  rateLimitRpm: 60,
  maxConcurrent: 4,
  monthlyRequestQuota: 2,
  hardStopOnQuota: true,
  allowedEnvironments: [OWNER.environment],
};

describe('SubmitSpeakingGradingJob', () => {
  it('creates the job through only the admission-aware creation capability', async () => {
    const createWithAdmission = jest.fn(
      async (input: { readonly job: { readonly audioAssetId: string } }) => {
        expect(input.job.audioAssetId).toBe(ASSET_ID);
        return { created: true as const };
      },
    );
    const useCase = new SubmitSpeakingGradingJob(
      { createWithAdmission },
      { enqueue: async () => undefined },
      Object.assign(new FakeAudioRepository(), {
        assets: new Map([[ASSET_ID, speakingAsset()]]),
      }),
      { consume: async () => ({ stage: 'admitted' }) },
      {
        reserve: async () => true,
        release: async () => undefined,
        allowanceFor: async () => null,
      },
      {
        execute: async (_input, work) => ({
          result: await work({
            signal: new AbortController().signal,
            deadlineAt: context().deadlineAt,
          }),
          replay: false,
        }),
      },
      { isSuspended: async () => false },
      () => undefined,
      {
        organizationLimit: 6,
        environmentLimit: 12,
        durationEstimateSeconds: 300,
      },
      () => NOW,
    );

    const { result: accepted, replay } = await useCase.execute({
      context: context(),
      authenticated,
      request: REQUEST_BODY,
    });
    expect(accepted.job_id.startsWith('sgj_')).toBe(true);
    expect(accepted.status).toBe('queued');
    expect(replay).toBe(false);
    expect(createWithAdmission).toHaveBeenCalledTimes(1);
  });
});
