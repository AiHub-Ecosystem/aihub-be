import type { OperationSuspensionPort } from './operation-suspension.port';
import { requireOperationEnabled } from './require-operation-enabled';

describe('requireOperationEnabled', () => {
  const operation = 'writing.task1.grade' as const;

  it('allows an enabled operation without recording a refusal', async () => {
    const recordRefusal = jest.fn();
    const suspension: OperationSuspensionPort = {
      isSuspended: async () => false,
    };

    await expect(
      requireOperationEnabled(
        suspension,
        operation,
        'production',
        recordRefusal,
      ),
    ).resolves.toBeUndefined();
    expect(recordRefusal).not.toHaveBeenCalled();
  });

  it.each([
    ['suspended', async (): Promise<boolean> => true],
    [
      'state_unavailable',
      async (): Promise<boolean> => Promise.reject(new Error('offline')),
    ],
  ] as const)(
    'fails closed with a retryable public error when state is %s',
    async (reason, isSuspended) => {
      const recordRefusal = jest.fn();
      const suspension: OperationSuspensionPort = {
        isSuspended: async () => isSuspended(),
      };

      await expect(
        requireOperationEnabled(
          suspension,
          operation,
          'sandbox',
          recordRefusal,
        ),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
        localRefusal: true,
      });
      expect(recordRefusal).toHaveBeenCalledWith(operation, 'sandbox', reason);
    },
  );
});
