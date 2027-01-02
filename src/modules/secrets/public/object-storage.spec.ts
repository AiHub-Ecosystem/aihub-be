import { Readable } from 'node:stream';

import { AppError } from '@/common/errors/app-error';
import { registry } from '@/common/observability/metrics/registry';
import { readObjectStorageBody } from './object-storage';

const BASE_OPTIONS = {
  code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE' as const,
  unavailableMessage: 'Speaking audio storage is unavailable',
  maxBytes: 16,
};

describe('readObjectStorageBody', () => {
  it('releases a pre-aborted body without reading it', async () => {
    const controller = new AbortController();
    controller.abort(
      Object.assign(new Error('already cancelled'), { name: 'AbortError' }),
    );
    const transformToByteArray = jest.fn(async () => new Uint8Array([1]));
    const destroy = jest.fn();
    const body = { transformToByteArray, destroy };

    await expect(
      readObjectStorageBody(body, {
        ...BASE_OPTIONS,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      diagnostic: 'object_storage:cancelled',
      retryable: true,
    });
    expect(transformToByteArray).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled Web-style body on abort and settles promptly', async () => {
    const controller = new AbortController();
    const cancel = jest.fn(async () => undefined);
    const body = {
      transformToByteArray: () => new Promise<Uint8Array>(() => undefined),
      cancel,
    };
    const pending = readObjectStorageBody(body, {
      ...BASE_OPTIONS,
      signal: controller.signal,
    });

    await Promise.resolve();
    controller.abort(
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    );

    await expect(pending).rejects.toMatchObject({
      code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      diagnostic: 'object_storage:deadline',
      retryable: true,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      reason: 'deadline',
      abortReason: Object.assign(new Error('timed out'), {
        name: 'TimeoutError',
      }),
    },
    {
      reason: 'cancelled',
      abortReason: Object.assign(new Error('cancelled'), {
        name: 'AbortError',
      }),
    },
  ] as const)(
    'counts one streamed $reason abort once and releases the body once',
    async ({ reason, abortReason }) => {
      const controller = new AbortController();
      let resolveRead: ((result: IteratorResult<unknown>) => void) | undefined;
      let markReadStarted: (() => void) | undefined;
      const readStarted = new Promise<void>((resolve) => {
        markReadStarted = resolve;
      });
      const destroy = jest.fn(() =>
        resolveRead?.({ done: true, value: undefined }),
      );
      const body = {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            markReadStarted?.();
            return new Promise<IteratorResult<unknown>>((resolve) => {
              resolveRead = resolve;
            });
          },
        }),
        destroy,
      };
      const metric = registry.getSingleMetric(
        'aihub_object_storage_failures_total',
      );
      const total = async (): Promise<number> =>
        (await metric?.get())?.values.find(
          (entry) => entry.labels['reason'] === reason,
        )?.value ?? 0;
      const before = await total();
      const pending = readObjectStorageBody(body, {
        ...BASE_OPTIONS,
        signal: controller.signal,
      });

      await readStarted;
      controller.abort(abortReason);

      await expect(pending).rejects.toMatchObject({
        code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
        diagnostic: `object_storage:${reason}`,
        retryable: true,
      });
      expect((await total()) - before).toBe(1);
      expect(destroy).toHaveBeenCalledTimes(1);
    },
  );

  it('cancels a Web-style cancel rejection without surfacing an unhandled rejection', async () => {
    const controller = new AbortController();
    const cancel = jest.fn(async () => {
      throw new Error('cancel failed');
    });
    const body = {
      transformToByteArray: () => new Promise<Uint8Array>(() => undefined),
      cancel,
    };
    const pending = readObjectStorageBody(body, {
      ...BASE_OPTIONS,
      signal: controller.signal,
    });

    controller.abort(
      Object.assign(new Error('cancelled'), { name: 'AbortError' }),
    );

    await expect(pending).rejects.toMatchObject({
      code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      diagnostic: 'object_storage:cancelled',
      retryable: true,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('returns the full payload when a streamed body completes before abort', async () => {
    const controller = new AbortController();
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener');
    const body = Readable.from([Buffer.from('ab'), Buffer.from('cde')]);

    const bytes = await readObjectStorageBody(body, {
      ...BASE_OPTIONS,
      signal: controller.signal,
      maxBytes: 5,
    });

    expect(Buffer.from(bytes).toString('utf8')).toBe('abcde');
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('destroys a body that yields a non-byte chunk', async () => {
    const controller = new AbortController();
    const destroy = jest.fn();
    const body = {
      [Symbol.asyncIterator]: async function* () {
        yield 'not-bytes';
      },
      destroy,
    };

    await expect(
      readObjectStorageBody(body, {
        ...BASE_OPTIONS,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      diagnostic: 'object_storage:unavailable',
    });
    expect(destroy).toHaveBeenCalled();
  });

  it('stops reading and releases the stream when chunks exceed maxBytes', async () => {
    const controller = new AbortController();
    const destroy = jest.fn();
    let yielded = 0;
    const body = {
      [Symbol.asyncIterator]: async function* () {
        yielded += 1;
        yield Buffer.alloc(6, 1);
        yielded += 1;
        yield Buffer.alloc(6, 2);
        yielded += 1;
        yield Buffer.alloc(6, 3);
      },
      destroy,
    };

    await expect(
      readObjectStorageBody(body, {
        ...BASE_OPTIONS,
        signal: controller.signal,
        maxBytes: 10,
        onTooLarge: () =>
          new AppError({
            code: 'PAYLOAD_TOO_LARGE',
            message: 'custom too large',
            retryable: false,
          }),
      }),
    ).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'custom too large',
    });
    expect(yielded).toBe(2);
    expect(destroy).toHaveBeenCalled();
  });
});
