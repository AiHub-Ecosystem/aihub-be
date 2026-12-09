import { runErasureStatusCommand } from './user-account-closure';

const USER_ID = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CREATED = new Date('2026-12-09T01:02:03.000Z');
const UPDATED = new Date('2026-12-09T01:03:04.000Z');
const COMPLETED = new Date('2026-12-09T01:04:05.000Z');

function harness(
  status:
    | {
        readonly operationId: string;
        readonly status: string;
        readonly createdAt: Date;
        readonly updatedAt: Date;
        readonly completedAt: Date | null;
        readonly steps: readonly {
          readonly stepName: string;
          readonly status: string;
          readonly attempts: number;
          readonly lastErrorCode: string | null;
          readonly updatedAt: Date;
          readonly lease: 'live' | 'expired' | 'none';
        }[];
      }
    | undefined,
) {
  const lines: string[] = [];
  let closes = 0;
  const run = () =>
    runErasureStatusCommand({
      databaseUrl: 'postgres://unused/runtime',
      userAccountId: USER_ID,
      emit: (line) => lines.push(line),
      statusReader: {
        readStatus: async (userAccountId) => {
          expect(userAccountId).toBe(USER_ID);
          return status;
        },
        close: async () => {
          closes += 1;
        },
      },
    });
  return { lines, run, closes: () => closes };
}

it('prints workflow and step progress without personal data', async () => {
  const { lines, run, closes } = harness({
    operationId: 'uae_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    status: 'in_progress',
    createdAt: CREATED,
    updatedAt: UPDATED,
    completedAt: null,
    steps: [
      {
        stepName: 'avatar',
        status: 'running',
        attempts: 2,
        lastErrorCode: null,
        updatedAt: UPDATED,
        lease: 'live',
      },
      {
        stepName: 'refresh_tokens',
        status: 'failed',
        attempts: 1,
        lastErrorCode: 'database_error',
        updatedAt: UPDATED,
        lease: 'none',
      },
      {
        stepName: 'user_accounts',
        status: 'pending',
        attempts: 0,
        lastErrorCode: null,
        updatedAt: CREATED,
        lease: 'expired',
      },
    ],
  });

  await expect(run()).resolves.toBe('found');
  expect(lines).toEqual([
    `operation_id=uae_01ARZ3NDEKTSV4RRFFQ69G5FAV status=in_progress created_at=${CREATED.toISOString()} updated_at=${UPDATED.toISOString()} completed_at=-`,
    `step_name=avatar status=running attempts=2 last_error_code=- updated_at=${UPDATED.toISOString()} lease=live`,
    `step_name=refresh_tokens status=failed attempts=1 last_error_code=database_error updated_at=${UPDATED.toISOString()} lease=none`,
    `step_name=user_accounts status=pending attempts=0 last_error_code=- updated_at=${CREATED.toISOString()} lease=expired`,
  ]);
  expect(lines.join('\n')).not.toMatch(
    /claimed_by|completion_evidence|@|username|token=/,
  );
  expect(closes()).toBe(1);
});

it('prints completed_at when the workflow is completed', async () => {
  const { lines, run } = harness({
    operationId: 'uae_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    status: 'completed',
    createdAt: CREATED,
    updatedAt: COMPLETED,
    completedAt: COMPLETED,
    steps: [],
  });

  await expect(run()).resolves.toBe('found');
  expect(lines).toEqual([
    `operation_id=uae_01ARZ3NDEKTSV4RRFFQ69G5FAV status=completed created_at=${CREATED.toISOString()} updated_at=${COMPLETED.toISOString()} completed_at=${COMPLETED.toISOString()}`,
  ]);
});

it('reports a missing workflow', async () => {
  const { lines, run, closes } = harness(undefined);

  await expect(run()).resolves.toBe('not_found');
  expect(lines).toEqual([`No erasure workflow for ${USER_ID}.`]);
  expect(closes()).toBe(1);
});
