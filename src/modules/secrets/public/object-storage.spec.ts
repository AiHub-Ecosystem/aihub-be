import { Readable } from 'node:stream';

import { AppError } from '@/common/errors/app-error';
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
