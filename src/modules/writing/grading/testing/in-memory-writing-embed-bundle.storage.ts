import { Readable } from 'node:stream';

import type {
  WritingEmbedBundleObject,
  WritingEmbedBundleStoragePort,
} from '@/modules/writing/grading/application/writing-embed-bundle.port';

/** Test double for the pinned embed bundle store, shared by the HTTP specs. */
export class InMemoryWritingEmbedBundleStorage
  implements WritingEmbedBundleStoragePort
{
  private readonly files = new Map<
    string,
    { readonly body: string; readonly contentType?: string }
  >();

  put(key: string, body: string, contentType?: string): void {
    this.files.set(key, {
      body,
      ...(contentType === undefined ? {} : { contentType }),
    });
  }

  clear(): void {
    this.files.clear();
  }

  open(
    key: string,
    _signal: AbortSignal,
  ): Promise<WritingEmbedBundleObject | undefined> {
    const file = this.files.get(key);
    if (file === undefined) return Promise.resolve(undefined);
    return Promise.resolve({
      body: Readable.from([file.body]),
      ...(file.contentType === undefined
        ? {}
        : { contentType: file.contentType }),
    });
  }
}
