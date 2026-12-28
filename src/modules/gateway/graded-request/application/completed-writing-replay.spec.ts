import type { IdempotencyServicePort } from '@/modules/idempotency/application/idempotency-service.port';
import { RETRY_BUDGET_OPERATIONS } from './admit-graded-request';
import { findCompletedWritingReplay } from './completed-writing-replay';

const replay = { responseStatus: 200, responseBody: { data: {} } };
const attempt = {
  organizationId: 'org_acme',
  operation: 'writing.task1.grade',
  environment: 'production',
  idempotencyKey: 'key-1',
  actorId: 'user_acme',
  requestBody: { essay: 'A clear response.' },
} as const;

function serviceFinding(result: unknown) {
  const findCompletedReplay = jest.fn().mockResolvedValue(result);
  return {
    service: { findCompletedReplay } as unknown as IdempotencyServicePort,
    findCompletedReplay,
  };
}

describe('findCompletedWritingReplay', () => {
  it.each(
    RETRY_BUDGET_OPERATIONS.filter((operation) =>
      operation.startsWith('writing.'),
    ),
  )(
    'looks up %s with the complete replay identity, environment, and validated body',
    async (operation) => {
      const { service, findCompletedReplay } = serviceFinding(replay);
      await expect(
        findCompletedWritingReplay(service, {
          ...attempt,
          operation,
          environment: 'sandbox',
        }),
      ).resolves.toEqual(replay);
      expect(findCompletedReplay).toHaveBeenCalledWith({
        organizationId: 'org_acme',
        operation,
        environment: 'sandbox',
        actorId: 'user_acme',
        idempotencyKey: 'key-1',
        requestBody: attempt.requestBody,
      });
    },
  );

  it('does not query for unsupported operations or a missing key', async () => {
    const { service, findCompletedReplay } = serviceFinding(replay);
    await expect(
      findCompletedWritingReplay(service, {
        ...attempt,
        operation: 'speaking.v2.question-grading',
      }),
    ).resolves.toBeUndefined();
    await expect(
      findCompletedWritingReplay(service, {
        ...attempt,
        idempotencyKey: undefined,
      }),
    ).resolves.toBeUndefined();
    expect(findCompletedReplay).not.toHaveBeenCalled();
  });

  it('propagates a lookup failure instead of reporting no replay', async () => {
    const failure = new Error('store');
    const service = {
      findCompletedReplay: jest.fn().mockRejectedValue(failure),
    } as unknown as IdempotencyServicePort;
    await expect(findCompletedWritingReplay(service, attempt)).rejects.toBe(
      failure,
    );
  });
});
