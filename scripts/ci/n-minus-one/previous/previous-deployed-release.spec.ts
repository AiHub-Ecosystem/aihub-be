import { previousDeployedRelease } from './previous-deployed-release';

function workflowRun(
  id: number,
  sha: string,
  status = 'completed',
  conclusion: string | null = 'success',
) {
  return {
    id,
    head_branch: 'main',
    head_sha: sha,
    event: 'workflow_run',
    status,
    conclusion,
    created_at: '2026-10-28T03:00:00Z',
    updated_at: '2026-10-28T03:00:00Z',
  };
}

function ciRun(id: number, sha: string, updatedAt: string) {
  return {
    ...workflowRun(id, sha),
    event: 'push',
    updated_at: updatedAt,
  };
}

function queuedFetch(
  ...payloads: unknown[]
): jest.MockedFunction<typeof fetch> {
  const fetchImpl = jest.fn<Promise<Response>, [string, RequestInit?]>();
  for (const payload of payloads) {
    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify(payload), { status: 200 }),
    );
  }
  return fetchImpl as unknown as jest.MockedFunction<typeof fetch>;
}

function productionStep(conclusion: string) {
  return {
    name: 'Deploy Production and verify caller IP',
    conclusion,
  };
}

function sandboxStep(conclusion: string) {
  return {
    name: 'Deploy Sandbox release and verify caller IP',
    conclusion,
  };
}

function finalHealth(conclusion: string) {
  return { name: 'Final public health window', conclusion };
}

describe('previousDeployedRelease', () => {
  it('selects a Production cutover even when the later Sandbox deploy fails', async () => {
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          workflowRun(3, '3'.repeat(40), 'completed', 'failure'),
          workflowRun(2, '2'.repeat(40)),
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'failure',
            steps: [
              productionStep('success'),
              sandboxStep('failure'),
              finalHealth('skipped'),
            ],
          },
        ],
      },
      { artifacts: [] },
      {
        workflow_runs: [ciRun(4, '3'.repeat(40), '2026-10-28T02:59:00Z')],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [sandboxStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [] },
      { workflow_runs: [ciRun(1, '2'.repeat(40), '2026-10-28T02:59:00Z')] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha: '3'.repeat(40),
        activeSandboxSha: '2'.repeat(40),
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 3, sha: '3'.repeat(40), digestRunId: 4 },
      sandbox: { runId: 2, sha: '2'.repeat(40), digestRunId: 1 },
    });
  });

  it('selects the host-active revision after a manual rollback', async () => {
    const activeProductionSha = '2'.repeat(40);
    const latestSha = '3'.repeat(40);
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          workflowRun(3, latestSha),
          workflowRun(2, activeProductionSha),
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [sandboxStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha,
        activeSandboxSha: latestSha,
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 2, sha: activeProductionSha, digestRunId: 2 },
      sandbox: { runId: 3, sha: latestSha, digestRunId: 3 },
    });
  });

  it('finds the CD run that followed the active revision CI when main had moved on', async () => {
    const activeProductionSha = '2'.repeat(40);
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          {
            ...workflowRun(7, '9'.repeat(40)),
            created_at: '2026-10-28T03:00:05Z',
          },
        ],
      },
      {
        workflow_runs: [
          ciRun(1, activeProductionSha, '2026-10-28T03:00:00Z'),
          ciRun(2, '8'.repeat(40), '2026-10-28T02:00:00Z'),
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha,
        activeSandboxDisabled: true,
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 7, sha: activeProductionSha, digestRunId: 7 },
      sandbox: null,
    });
  });

  it('recovers a host revision whose superseded CD cutover was skipped', async () => {
    const activeProductionSha = '2'.repeat(40);
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          {
            ...workflowRun(7, '9'.repeat(40)),
            created_at: '2026-10-28T03:00:05Z',
          },
        ],
      },
      {
        workflow_runs: [ciRun(1, activeProductionSha, '2026-10-28T03:00:00Z')],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('skipped'), finalHealth('skipped')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha,
        activeSandboxDisabled: true,
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 7, sha: activeProductionSha, digestRunId: 7 },
      sandbox: null,
    });
  });

  it('uses the CI revision when CD run head moved after its image build', async () => {
    const deployedSha = '2'.repeat(40);
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          {
            ...workflowRun(7, '9'.repeat(40)),
            created_at: '2026-10-28T03:00:05Z',
          },
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('success'), finalHealth('success')],
          },
        ],
      },
      {
        workflow_runs: [ciRun(1, deployedSha, '2026-10-28T03:00:00Z')],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeSandboxDisabled: true,
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 7, sha: deployedSha, digestRunId: 7 },
      sandbox: null,
    });
  });

  it('fails closed when no CD run followed the active revision CI', async () => {
    const fetchImpl = queuedFetch(
      { workflow_runs: [workflowRun(7, '9'.repeat(40))] },
      { workflow_runs: [ciRun(1, '2'.repeat(40), '2026-10-28T01:00:00Z')] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha: '2'.repeat(40),
        activeSandboxDisabled: true,
        fetchImpl,
      }),
    ).rejects.toThrow('No successful deployed Production revision');
  });

  it('fails closed when the host reports an invalid active revision', async () => {
    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha: 'unknown',
        fetchImpl: queuedFetch({ workflow_runs: [] }),
      }),
    ).rejects.toThrow('Active Production revision is not a commit SHA');
  });

  it('skips the historical Sandbox release when the host says Sandbox is disabled', async () => {
    const activeProductionSha = '3'.repeat(40);
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          workflowRun(3, activeProductionSha),
          workflowRun(2, '2'.repeat(40)),
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha,
        activeSandboxDisabled: true,
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 3, sha: activeProductionSha, digestRunId: 3 },
      sandbox: null,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('allows an explicitly disabled Sandbox tier with no Sandbox deployment history', async () => {
    const activeProductionSha = '3'.repeat(40);
    const fetchImpl = queuedFetch(
      { workflow_runs: [workflowRun(3, activeProductionSha)] },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha,
        activeSandboxDisabled: true,
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 3, sha: activeProductionSha, digestRunId: 3 },
      sandbox: null,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('fails closed when Sandbox is enabled but its active revision is invalid', async () => {
    const fetchImpl = queuedFetch(
      { workflow_runs: [workflowRun(3, '3'.repeat(40))] },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha: '3'.repeat(40),
        activeSandboxSha: 'unknown',
        fetchImpl,
      }),
    ).rejects.toThrow('Active Sandbox revision is not a commit SHA');
  });

  it('falls back when the Production cutover did not pass', async () => {
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          workflowRun(3, '3'.repeat(40), 'completed', 'failure'),
          {
            ...workflowRun(2, '2'.repeat(40)),
            created_at: '2026-10-28T02:58:05Z',
          },
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'failure',
            steps: [productionStep('failure')],
          },
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [
              productionStep('success'),
              sandboxStep('success'),
              finalHealth('success'),
            ],
          },
        ],
      },
      {
        workflow_runs: [ciRun(1, '2'.repeat(40), '2026-10-28T02:58:00Z')],
      },
      { artifacts: [] },
      {
        workflow_runs: [ciRun(1, '2'.repeat(40), '2026-10-28T02:58:00Z')],
      },
      { artifacts: [] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 2, sha: '2'.repeat(40), digestRunId: 1 },
      sandbox: { runId: 2, sha: '2'.repeat(40), digestRunId: 1 },
    });
  });

  it('fails closed when the Production final health window rolls back', async () => {
    const fetchImpl = queuedFetch(
      { workflow_runs: [workflowRun(3, '3'.repeat(40))] },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'failure',
            steps: [
              productionStep('success'),
              sandboxStep('success'),
              finalHealth('failure'),
            ],
          },
        ],
      },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        fetchImpl,
      }),
    ).rejects.toThrow(
      'CD run 3 failed its final public health window after Production cutover; active revision is unresolved',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('uses the exact digest artifact recorded by the Production CD run', async () => {
    const fetchImpl = queuedFetch(
      { workflow_runs: [workflowRun(3, '3'.repeat(40))] },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [
              productionStep('success'),
              sandboxStep('success'),
              finalHealth('success'),
            ],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha: '3'.repeat(40),
        activeSandboxSha: '3'.repeat(40),
        fetchImpl,
      }),
    ).resolves.toEqual({
      production: { runId: 3, sha: '3'.repeat(40), digestRunId: 3 },
      sandbox: { runId: 3, sha: '3'.repeat(40), digestRunId: 3 },
    });
  });

  it('fails closed when the Production release digest has no matching CI publication', async () => {
    const fetchImpl = queuedFetch(
      { workflow_runs: [workflowRun(3, '3'.repeat(40))] },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [
              productionStep('success'),
              sandboxStep('success'),
              finalHealth('success'),
            ],
          },
        ],
      },
      { artifacts: [] },
      { workflow_runs: [] },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha: '3'.repeat(40),
        fetchImpl,
      }),
    ).rejects.toThrow(
      'CI image digest cannot be uniquely recovered for deployed release ' +
        '3'.repeat(40),
    );
  });

  it('fails closed when legacy CD history cannot distinguish successful CI builds for one SHA', async () => {
    const sha = '3'.repeat(40);
    const fetchImpl = queuedFetch(
      { workflow_runs: [workflowRun(3, sha)] },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [
              productionStep('success'),
              sandboxStep('success'),
              finalHealth('success'),
            ],
          },
        ],
      },
      { artifacts: [] },
      {
        workflow_runs: [
          ciRun(5, sha, '2026-10-28T02:59:30Z'),
          ciRun(4, sha, '2026-10-28T02:59:00Z'),
        ],
      },
    );

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        activeProductionSha: sha,
        fetchImpl,
      }),
    ).rejects.toThrow(
      `CI image digest cannot be uniquely recovered for deployed release ${sha}`,
    );
  });

  it('ignores a CD run that still waits for its release approval', async () => {
    const deployed = '2'.repeat(40);
    const fetchImpl = queuedFetch(
      {
        workflow_runs: [
          workflowRun(3, '3'.repeat(40), 'waiting', null),
          workflowRun(2, deployed),
        ],
      },
      {
        jobs: [
          {
            name: 'Blue-green deploy to VPS',
            conclusion: 'success',
            steps: [productionStep('success'), finalHealth('success')],
          },
        ],
      },
      { artifacts: [{ name: 'image-digest', expired: false }] },
    );

    const release = await previousDeployedRelease({
      repository: 'AiHub-Ecosystem/aihub-be',
      token: 'test-token',
      activeProductionSha: deployed,
      activeSandboxDisabled: true,
      fetchImpl,
    });

    expect(release.production).toEqual({
      runId: 2,
      sha: deployed,
      digestRunId: 2,
    });
  });

  it('fails closed while a CD run may still change the rollback target', async () => {
    const fetchImpl = queuedFetch({
      workflow_runs: [workflowRun(4, '4'.repeat(40), 'in_progress', null)],
    });

    await expect(
      previousDeployedRelease({
        repository: 'AiHub-Ecosystem/aihub-be',
        token: 'test-token',
        fetchImpl,
      }),
    ).rejects.toThrow('CD run 4 is still active; retry after it completes');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).not.toEqual(
      expect.stringContaining('status='),
    );
  });
});
