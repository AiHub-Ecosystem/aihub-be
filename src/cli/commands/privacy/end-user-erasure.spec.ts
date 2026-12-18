import type { EndUserErasureStore } from '@/modules/privacy/application/end-user-erasure.port';

import {
  runAbandonEndUserErasureCommand,
  runEndUserErasureStatusCommand,
  runResumeEndUserErasureCommand,
  runStartEndUserErasureCommand,
} from './end-user-erasure';

const SUBJECT = { organizationId: 'org_acme', endUserId: 'learner-1' };

function store(
  overrides: Partial<EndUserErasureStore> = {},
): EndUserErasureStore {
  return {
    start: async () => ({ operationId: 'eue_1', created: true }),
    isFenced: async () => true,
    now: async () => new Date('2026-12-15T12:00:00Z'),
    claim: async () => [],
    record: async () => true,
    finalize: async () => 'in_progress',
    status: async () => ({
      operationId: 'eue_1',
      organizationId: SUBJECT.organizationId,
      endUserId: SUBJECT.endUserId,
      status: 'in_progress',
      createdAt: new Date('2026-12-15T12:00:00Z'),
      updatedAt: new Date('2026-12-15T12:01:00Z'),
      completedAt: null,
      steps: [
        {
          environment: 'production',
          stepName: 'drain',
          status: 'pending',
          attempts: 0,
          lastErrorCode: null,
          evidence: {},
          updatedAt: new Date('2026-12-15T12:00:00Z'),
        },
      ],
    }),
    resume: async () => true,
    abandon: async () => true,
    ...overrides,
  };
}

describe('end-user erasure Operator commands', () => {
  it('refuses to start without the reviewed flag or an existing Organization', async () => {
    const lines: string[] = [];
    await expect(
      runStartEndUserErasureCommand({
        store: store(),
        subject: SUBJECT,
        reason: 'support-123',
        actor: 'operator',
        reviewed: false,
        organizationIsActive: async () => true,
        emit: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      runStartEndUserErasureCommand({
        store: store(),
        subject: SUBJECT,
        reason: 'support-123',
        actor: 'operator',
        reviewed: true,
        organizationIsActive: async () => false,
        emit: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(lines).toEqual([]);
  });

  it('starts an erasure and prints only its operation id and creation flag', async () => {
    const lines: string[] = [];
    await expect(
      runStartEndUserErasureCommand({
        store: store(),
        subject: SUBJECT,
        reason: 'support-123',
        actor: 'operator',
        reviewed: true,
        organizationIsActive: async () => true,
        emit: (line) => lines.push(line),
      }),
    ).resolves.toEqual({ operationId: 'eue_1', created: true });
    expect(lines).toEqual(['operation_id=eue_1 created=true']);
  });

  it('prints the coarse state and a row for every step', async () => {
    const lines: string[] = [];
    await expect(
      runEndUserErasureStatusCommand({
        store: store(),
        subject: SUBJECT,
        emit: (line) => lines.push(line),
      }),
    ).resolves.toBe('found');
    expect(lines[0]).toContain('status=in_progress');
    expect(lines[1]).toContain('step_name=drain');
  });

  it('reports resume and requires a non-empty abandon reason', async () => {
    const lines: string[] = [];
    await expect(
      runResumeEndUserErasureCommand({
        store: store(),
        subject: SUBJECT,
        actor: 'operator',
        reason: 'provider fixed',
        emit: (line) => lines.push(line),
      }),
    ).resolves.toBe(true);
    await expect(
      runAbandonEndUserErasureCommand({
        store: store(),
        subject: SUBJECT,
        actor: 'operator',
        reason: '  ',
        emit: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(lines).toEqual(['resumed=true']);
  });
});
