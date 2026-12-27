import type { Readable } from 'node:stream';

export interface WritingEmbedBundleObject {
  readonly body: Uint8Array | Readable;
  readonly contentType?: string;
}

export interface WritingEmbedBundleStoragePort {
  /**
   * Opens one pinned bundle file by its bundle-relative key, or `undefined`
   * when no bundle is configured or the key is absent.
   */
  open(
    key: string,
    signal: AbortSignal,
  ): Promise<WritingEmbedBundleObject | undefined>;
}

export const WRITING_EMBED_BUNDLE_STORAGE = Symbol(
  'WRITING_EMBED_BUNDLE_STORAGE',
);
