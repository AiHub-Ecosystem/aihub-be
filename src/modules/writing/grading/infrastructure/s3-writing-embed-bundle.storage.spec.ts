import { Readable } from 'node:stream';

import type { S3Client } from '@aws-sdk/client-s3';

import {
  DEFAULT_WRITING_EMBED_BUNDLE_MAX_ENTRIES,
  DEFAULT_WRITING_EMBED_BUNDLE_MAX_FILE_BYTES,
  DEFAULT_WRITING_EMBED_BUNDLE_MAX_TOTAL_BYTES,
  DEFAULT_WRITING_EMBED_BUNDLE_READ_TIMEOUT_MS,
  S3WritingEmbedBundleStorage,
} from './s3-writing-embed-bundle.storage';

function bodyOf(body: Uint8Array | Readable): Buffer {
  if (!Buffer.isBuffer(body)) {
    throw new Error('Expected cached Buffer body');
  }
  return body;
}

function fakeClient(
  send: (
    command: { input: { Bucket?: string; Key?: string } },
    options?: { abortSignal?: AbortSignal },
  ) => Promise<unknown>,
) {
  const fn = jest.fn(send);
  return { client: { send: fn } as unknown as S3Client, send: fn };
}

describe('S3WritingEmbedBundleStorage', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses bounded defaults suited to the pinned iframe bundle', () => {
    expect(DEFAULT_WRITING_EMBED_BUNDLE_MAX_FILE_BYTES).toBe(4 * 1024 * 1024);
    expect(DEFAULT_WRITING_EMBED_BUNDLE_MAX_TOTAL_BYTES).toBe(16 * 1024 * 1024);
    expect(DEFAULT_WRITING_EMBED_BUNDLE_MAX_ENTRIES).toBe(64);
    expect(DEFAULT_WRITING_EMBED_BUNDLE_READ_TIMEOUT_MS).toBe(10_000);
  });

  it('shares one in-flight read across concurrent callers and serves reusable bytes on repeat opens', async () => {
    const file = Readable.from([
      Buffer.from('<html><body>iframe</body></html>'),
    ]);
    const { client, send } = fakeClient(async () => ({
      Body: file,
      ContentType: 'text/html; charset=utf-8',
      ContentLength: Buffer.byteLength('<html><body>iframe</body></html>'),
    }));
    const storage = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0');

    const first = storage.open('index.html', new AbortController().signal);
    const second = storage.open('index.html', new AbortController().signal);

    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    const firstCall = send.mock.calls[0];
    expect(firstCall?.[0].input).toMatchObject({
      Bucket: 'embed',
      Key: 'embed/writing-micro/1.3.0/index.html',
    });
    expect(firstCall?.[1]?.abortSignal).toBeDefined();

    const [result1, result2] = await Promise.all([first, second]);
    const html = '<html><body>iframe</body></html>';
    expect(result1?.contentType).toBe('text/html; charset=utf-8');
    expect(result2?.contentType).toBe('text/html; charset=utf-8');
    expect(bodyOf(result1!.body).toString('utf8')).toBe(html);
    expect(bodyOf(result2!.body).toString('utf8')).toBe(html);

    const third = await storage.open(
      'index.html',
      new AbortController().signal,
    );
    expect(third?.contentType).toBe('text/html; charset=utf-8');
    expect(bodyOf(third!.body).toString('utf8')).toBe(html);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not cache absent files or failed reads', async () => {
    let calls = 0;
    const { client, send } = fakeClient(async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      }
      if (calls === 2) {
        throw new Error('storage boom');
      }
      if (calls === 3) {
        return {
          Body: Readable.from([Buffer.from('short')]),
          ContentLength: 100,
        };
      }
      return {
        Body: Readable.from([Buffer.from('ok')]),
        ContentLength: 2,
      };
    });
    const storage = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0');
    const signal = new AbortController().signal;

    expect(await storage.open('random.js', signal)).toBeUndefined();
    await expect(storage.open('random.js', signal)).rejects.toThrow(
      'storage boom',
    );
    await expect(storage.open('random.js', signal)).rejects.toThrow(
      'truncated',
    );
    const recovered = await storage.open('random.js', signal);
    expect(bodyOf(recovered!.body).toString('utf8')).toBe('ok');
    expect(send).toHaveBeenCalledTimes(4);

    const cached = await storage.open('random.js', signal);
    expect(bodyOf(cached!.body).toString('utf8')).toBe('ok');
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('does not let one aborted caller cancel or poison the shared read', async () => {
    let seenSignal: AbortSignal | undefined;
    const { client, send } = fakeClient(async (_cmd, options) => {
      seenSignal = options?.abortSignal;
      return {
        Body: Readable.from([Buffer.from('console.log(1);')]),
        ContentType: 'text/javascript',
        ContentLength: 15,
      };
    });
    const storage = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0');
    const caller1 = new AbortController();
    const caller2 = new AbortController();

    const p1 = storage.open('main.js', caller1.signal);
    const p2 = storage.open('main.js', caller2.signal);
    await Promise.resolve();

    caller1.abort(new Error('caller 1 disconnected'));
    await expect(p1).rejects.toThrow('caller 1 disconnected');
    expect(seenSignal?.aborted).toBe(false);

    const result2 = await p2;
    expect(bodyOf(result2!.body).toString('utf8')).toBe('console.log(1);');
    expect(send).toHaveBeenCalledTimes(1);

    const result3 = await storage.open('main.js', new AbortController().signal);
    expect(bodyOf(result3!.body).toString('utf8')).toBe('console.log(1);');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('gives the shared read its own deadline and retries after timeout', async () => {
    jest.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    let attempt = 0;
    const { client, send } = fakeClient(async (_cmd, options) => {
      attempt += 1;
      seenSignal = options?.abortSignal;
      if (attempt === 1) {
        return new Promise(() => undefined);
      }
      return {
        Body: Readable.from([Buffer.from('ready')]),
        ContentLength: 5,
      };
    });
    const storage = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0', {
      readTimeoutMs: 500,
    });

    const first = storage.open('app.js', new AbortController().signal);
    const timedOut = first.catch((error: unknown) => error);
    await Promise.resolve();
    expect(seenSignal?.aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(500);
    expect(await timedOut).toMatchObject({
      message: 'Writing embed bundle read timed out',
      retryable: true,
    });
    expect(seenSignal?.aborted).toBe(true);

    const second = await storage.open('app.js', new AbortController().signal);
    expect(bodyOf(second!.body).toString('utf8')).toBe('ready');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('bounds cache size and count without letting oversized names evict real files', async () => {
    const files = new Map<string, string>([
      ['embed/writing-micro/1.3.0/a.js', 'aaaa'],
      ['embed/writing-micro/1.3.0/b.js', 'bbbb'],
      ['embed/writing-micro/1.3.0/c.js', 'cccc'],
      ['embed/writing-micro/1.3.0/big.js', '0123456789'],
    ]);
    const { client, send } = fakeClient(async (cmd) => {
      const key = cmd.input.Key ?? '';
      const content = files.get(key);
      if (content === undefined) {
        throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      }
      return {
        Body: Readable.from([Buffer.from(content)]),
        ContentLength: Buffer.byteLength(content),
      };
    });
    const storage = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0', {
      maxFileBytes: 6,
      maxTotalBytes: 8,
      maxEntries: 2,
    });
    const signal = new AbortController().signal;

    await storage.open('a.js', signal);
    await storage.open('b.js', signal);
    expect(send).toHaveBeenCalledTimes(2);

    // Refresh a.js so b.js is evicted when c.js arrives.
    await storage.open('a.js', signal);
    expect(send).toHaveBeenCalledTimes(2);

    await storage.open('c.js', signal);
    expect(send).toHaveBeenCalledTimes(3);

    // a.js and c.js remain cached; b.js was evicted.
    await storage.open('a.js', signal);
    await storage.open('c.js', signal);
    expect(send).toHaveBeenCalledTimes(3);

    // Oversized files fail before bytes can be retained; real cached files
    // remain available and random names cannot evict them.
    const oversized = await storage.open('big.js', signal);
    expect(bodyOf(oversized!.body).toString('utf8')).toBe('0123456789');
    await storage.open('big.js', signal);
    expect(send).toHaveBeenCalledTimes(5);

    await storage.open('a.js', signal);
    await storage.open('c.js', signal);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('does not cache a stream without ContentLength that exceeds maxFileBytes', async () => {
    const { client, send } = fakeClient(async () => {
      return { Body: Readable.from([Buffer.from('0123456789')]) };
    });
    const storage = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0', {
      maxFileBytes: 4,
    });

    const signal = new AbortController().signal;
    const first = await storage.open('huge.js', signal);
    const second = await storage.open('huge.js', signal);
    expect(bodyOf(first!.body).toString('utf8')).toBe('0123456789');
    expect(bodyOf(second!.body).toString('utf8')).toBe('0123456789');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not cache a declared oversized file or evict real cached files', async () => {
    const { client, send } = fakeClient(async (cmd) => {
      if (cmd.input.Key?.endsWith('/real.js') === true) {
        return {
          Body: Readable.from([Buffer.from('ok')]),
          ContentLength: 2,
        };
      }
      return {
        Body: Readable.from([Buffer.from('0123456789')]),
        ContentLength: 10,
      };
    });
    const storage = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0', {
      maxFileBytes: 4,
      maxTotalBytes: 4,
      maxEntries: 1,
    });
    const signal = new AbortController().signal;

    await storage.open('real.js', signal);
    const oversized = await storage.open('random.js', signal);
    expect(bodyOf(oversized!.body).toString('utf8')).toBe('0123456789');
    await storage.open('random.js', signal);
    await storage.open('real.js', signal);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('returns undefined when unconfigured', async () => {
    const storage = new S3WritingEmbedBundleStorage(undefined, '', '');
    await expect(
      storage.open('index.html', new AbortController().signal),
    ).resolves.toBeUndefined();
  });
});
