import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isRecord } from '@/common/is-record';
import type {
  EmailRestoreRecoveryInput,
  EmailRestoreRecoveryResult,
  EmailRestoreRecoveryStore,
} from '@/modules/auth/public/email-outbox';
import {
  type EmailRestoreRecoverCliInput,
  runEmailRestoreRecoverCommand,
} from './email-restore-recover';

const RESTORE_POINT = '2026-12-20T09:00:00.000Z';
const FENCE_TIME = '2026-12-20T09:10:00.000Z';
const NOW = new Date('2026-12-20T10:00:00.000Z');

function parseLine(line: string | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(line ?? '');
  if (!isRecord(value)) throw new Error('expected a JSON object line');
  return value;
}

function fenceEnv(content?: string): NodeJS.ProcessEnv {
  const directory = mkdtempSync(join(tmpdir(), 'email-restore-recover-'));
  const path = join(directory, 'fence');
  if (content !== undefined) writeFileSync(path, content);
  return { AIHUB_RESTORE_FENCE_MARKER: path };
}

function heldFence(
  options: { readonly restorePoint?: string; readonly fenceTime?: string } = {},
): NodeJS.ProcessEnv {
  return fenceEnv(
    `restore_point=${options.restorePoint ?? RESTORE_POINT}\n` +
      `fence_time=${options.fenceTime ?? FENCE_TIME}\n`,
  );
}

function fakeStore(overrides: Partial<EmailRestoreRecoveryResult> = {}): {
  readonly store: EmailRestoreRecoveryStore;
  readonly calls: EmailRestoreRecoveryInput[];
  readonly closeCount: () => number;
} {
  const calls: EmailRestoreRecoveryInput[] = [];
  let closed = 0;
  const store: EmailRestoreRecoveryStore = {
    recover: async (input) => {
      calls.push(input);
      return {
        queued: 3,
        leftFenced: 1,
        leftAccepted: 0,
        leftQueued: 1,
        blockedMissingKey: 0,
        missingKeyVersions: [],
        cancellations: [],
        written: input.apply,
        blocked: false,
        ...overrides,
      };
    },
    close: async () => {
      closed += 1;
    },
  };
  return { store, calls, closeCount: () => closed };
}

function baseInput(
  overrides: Partial<EmailRestoreRecoverCliInput> = {},
): EmailRestoreRecoverCliInput {
  return {
    databaseUrl: 'postgres://user:secret@db.internal:5432/aihub',
    actor: 'ops-alice',
    restorePoint: RESTORE_POINT,
    apply: false,
    discardMissingKey: false,
    retainedKeyVersions: ['key-2026-12'],
    env: heldFence(),
    emit: () => undefined,
    now: () => NOW,
    ...overrides,
  };
}

describe('email:restore-recover command', () => {
  it('runs as a dry run by default and reports the plan', async () => {
    const lines: string[] = [];
    const { store, calls, closeCount } = fakeStore({
      cancellations: [
        {
          id: 'edr_token',
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
      ],
      written: false,
    });
    const result = await runEmailRestoreRecoverCommand(
      baseInput({ store, emit: (line) => lines.push(line) }),
    );

    expect(result.written).toBe(false);
    expect(calls).toEqual([
      {
        restorePoint: new Date(RESTORE_POINT),
        fenceTime: new Date(FENCE_TIME),
        now: NOW,
        apply: false,
        discardMissingKey: false,
        retainedKeyVersions: ['key-2026-12'],
      },
    ]);
    expect(closeCount()).toBe(1);
    expect(lines).toHaveLength(1);
    expect(parseLine(lines[0])).toEqual({
      event: 'email_restore_recover',
      mode: 'dry_run',
      actor: 'ops-alice',
      restore_point: RESTORE_POINT,
      safe_until: '2026-12-21T09:00:00.000Z',
      queued: 3,
      left_fenced: 1,
      left_accepted: 0,
      left_queued: 1,
      blocked_missing_key: 0,
      missing_key_versions: [],
      cancelled: 0,
      planned_cancellations: 1,
      cancellations: [
        {
          id: 'edr_token',
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
      ],
      written: false,
      blocked: false,
    });
  });

  it('applies the plan when --apply true is given', async () => {
    const lines: string[] = [];
    const { store, calls } = fakeStore({
      cancellations: [
        {
          id: 'edr_expired',
          kind: 'password_changed_notification',
          reason: 'restore_idempotency_expired',
        },
      ],
      written: true,
    });

    await runEmailRestoreRecoverCommand(
      baseInput({
        store,
        apply: true,
        emit: (line) => lines.push(line),
      }),
    );

    expect(calls[0]?.apply).toBe(true);
    const output = parseLine(lines[0]);
    expect(output['mode']).toBe('apply');
    expect(output['written']).toBe(true);
    expect(output['cancelled']).toBe(1);
    expect(output['planned_cancellations']).toBe(1);
    expect(output['cancellations']).toEqual([
      {
        id: 'edr_expired',
        kind: 'password_changed_notification',
        reason: 'restore_idempotency_expired',
      },
    ]);
  });

  it.each([false, true])(
    'refuses to run without a held restore fence when apply is %s',
    async (apply) => {
      const { store, calls } = fakeStore();

      await expect(
        runEmailRestoreRecoverCommand(
          baseInput({ store, apply, env: fenceEnv() }),
        ),
      ).rejects.toThrow('the restore fence does not hold');
      expect(calls).toEqual([]);
    },
  );

  it.each([false, true])(
    'refuses a Restore point that differs from the marker when apply is %s',
    async (apply) => {
      const { store, calls } = fakeStore();

      await expect(
        runEmailRestoreRecoverCommand(
          baseInput({
            store,
            apply,
            restorePoint: '2026-12-20T08:00:00.000Z',
            env: heldFence(),
          }),
        ),
      ).rejects.toThrow('--restore-point does not match the restore fence');
      expect(calls).toEqual([]);
    },
  );

  it('refuses a fence without a Restore point', async () => {
    const { store } = fakeStore();

    await expect(
      runEmailRestoreRecoverCommand(
        baseInput({
          store,
          env: fenceEnv(`fence_time=${FENCE_TIME}\n`),
        }),
      ),
    ).rejects.toThrow('the restore fence has no Restore point');
  });

  it.each([false, true])(
    'refuses a held fence without a readable fence_time when apply is %s',
    async (apply) => {
      for (const fenceTime of [undefined, 'not-a-timestamp']) {
        const { store, calls } = fakeStore();
        const content =
          `restore_point=${RESTORE_POINT}\n` +
          (fenceTime === undefined ? '' : `fence_time=${fenceTime}\n`);

        await expect(
          runEmailRestoreRecoverCommand(
            baseInput({ store, apply, env: fenceEnv(content) }),
          ),
        ).rejects.toThrow(
          'the restore fence marker has no readable fence_time and is damaged; check it with restore-fence.sh status and do not remove or recreate the marker',
        );
        expect(calls).toEqual([]);
      }
    },
  );

  it('requires --actor', async () => {
    const { store, calls } = fakeStore();

    await expect(
      runEmailRestoreRecoverCommand(baseInput({ store, actor: '  ' })),
    ).rejects.toThrow('--actor is required for email:restore-recover');
    expect(calls).toEqual([]);
  });

  it('requires an ISO-8601 Restore point', async () => {
    const { store, calls } = fakeStore();

    await expect(
      runEmailRestoreRecoverCommand(
        baseInput({ store, restorePoint: 'not-a-date' }),
      ),
    ).rejects.toThrow('--restore-point must be an ISO-8601 timestamp');
    expect(calls).toEqual([]);
  });

  it('names missing key versions and fails a blocked apply', async () => {
    const lines: string[] = [];
    const { store } = fakeStore({
      queued: 2,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 1,
      blockedMissingKey: 1,
      missingKeyVersions: ['key-2026-10'],
      cancellations: [
        {
          id: 'edr_token',
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
      ],
      written: false,
      blocked: true,
    });

    await expect(
      runEmailRestoreRecoverCommand(
        baseInput({ store, apply: true, emit: (line) => lines.push(line) }),
      ),
    ).rejects.toThrow('missing payload key version(s) key-2026-10');

    const output = parseLine(lines[0]);
    expect(output['blocked']).toBe(true);
    expect(output['written']).toBe(false);
    expect(output['cancelled']).toBe(0);
    expect(output['planned_cancellations']).toBe(1);
    expect(output['cancellations']).toEqual([
      {
        id: 'edr_token',
        kind: 'verification_email',
        reason: 'restore_token_invalidated',
      },
    ]);
    expect(output['blocked_missing_key']).toBe(1);
    expect(output['missing_key_versions']).toEqual(['key-2026-10']);
  });

  it('passes --discard-missing-key true and reports the discarded rows', async () => {
    const lines: string[] = [];
    const { store, calls } = fakeStore({
      queued: 1,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 0,
      blockedMissingKey: 0,
      missingKeyVersions: ['key-2026-10'],
      cancellations: [
        {
          id: 'edr_discard',
          kind: 'password_changed_notification',
          reason: 'restore_key_unavailable',
        },
      ],
      written: true,
      blocked: false,
    });

    await runEmailRestoreRecoverCommand(
      baseInput({
        store,
        apply: true,
        discardMissingKey: true,
        emit: (line) => lines.push(line),
      }),
    );

    expect(calls[0]?.discardMissingKey).toBe(true);
    const output = parseLine(lines[0]);
    expect(output['cancelled']).toBe(1);
    expect(output['planned_cancellations']).toBe(1);
    expect(output['cancellations']).toEqual([
      {
        id: 'edr_discard',
        kind: 'password_changed_notification',
        reason: 'restore_key_unavailable',
      },
    ]);
    expect(output['missing_key_versions']).toEqual(['key-2026-10']);
  });

  it('lists every cancelled row id with its reason in the output', async () => {
    const lines: string[] = [];
    const { store } = fakeStore({
      queued: 5,
      cancellations: [
        {
          id: 'edr_1',
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
        {
          id: 'edr_2',
          kind: 'organization_invite_email',
          reason: 'restore_token_invalidated',
        },
        {
          id: 'edr_3',
          kind: 'password_changed_notification',
          reason: 'restore_idempotency_expired',
        },
      ],
      written: true,
    });

    await runEmailRestoreRecoverCommand(
      baseInput({ store, apply: true, emit: (line) => lines.push(line) }),
    );

    const output = parseLine(lines[0]);
    expect(output['cancelled']).toBe(3);
    expect(output['planned_cancellations']).toBe(3);
    expect(output['cancellations']).toEqual([
      {
        id: 'edr_1',
        kind: 'verification_email',
        reason: 'restore_token_invalidated',
      },
      {
        id: 'edr_2',
        kind: 'organization_invite_email',
        reason: 'restore_token_invalidated',
      },
      {
        id: 'edr_3',
        kind: 'password_changed_notification',
        reason: 'restore_idempotency_expired',
      },
    ]);
  });

  it('emits the result before a failing store close', async () => {
    const lines: string[] = [];
    const store: EmailRestoreRecoveryStore = {
      recover: async () => ({
        queued: 1,
        leftFenced: 0,
        leftAccepted: 0,
        leftQueued: 0,
        blockedMissingKey: 0,
        missingKeyVersions: [],
        cancellations: [
          {
            id: 'edr_closed',
            kind: 'verification_email',
            reason: 'restore_token_invalidated',
          },
        ],
        written: true,
        blocked: false,
      }),
      close: async () => {
        throw new Error('close failed');
      },
    };

    await expect(
      runEmailRestoreRecoverCommand(
        baseInput({ store, apply: true, emit: (line) => lines.push(line) }),
      ),
    ).rejects.toThrow(
      'operator command cleanup failed: repository close failed',
    );
    expect(lines).toHaveLength(1);
    expect(parseLine(lines[0])).toMatchObject({
      event: 'email_restore_recover',
      mode: 'apply',
      cancelled: 1,
      planned_cancellations: 1,
      written: true,
    });
  });
});
