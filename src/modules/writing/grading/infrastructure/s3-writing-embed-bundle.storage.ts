import type { Readable } from 'node:stream';

import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';

import type {
  WritingEmbedBundleObject,
  WritingEmbedBundleStoragePort,
} from '@/modules/writing/grading/application/writing-embed-bundle.port';

function isMissingObject(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return false;
  }
  return error.name === 'NoSuchKey' || error.name === 'NoSuchBucket';
}

/**
 * Streams pinned embed bundles from SeaweedFS (#2412, ADR-0254 decision 26):
 * keys live under `embed/writing-micro/<version>/` in the embed bucket, and
 * the version is repinned by runtime configuration without a rebuild.
 */
export class S3WritingEmbedBundleStorage
  implements WritingEmbedBundleStoragePort
{
  constructor(
    private readonly client: S3Client | undefined,
    private readonly bucket: string | undefined,
    private readonly version: string | undefined,
  ) {}

  async open(
    key: string,
    signal: AbortSignal,
  ): Promise<WritingEmbedBundleObject | undefined> {
    if (
      this.client === undefined ||
      this.bucket === undefined ||
      this.bucket.length === 0 ||
      this.version === undefined ||
      this.version.length === 0
    ) {
      return undefined;
    }
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: `embed/writing-micro/${this.version}/${key}`,
        }),
        { abortSignal: signal },
      );
      if (response.Body === undefined) return undefined;
      return {
        body: response.Body as Readable,
        ...(response.ContentType === undefined
          ? {}
          : { contentType: response.ContentType }),
      };
    } catch (error) {
      if (isMissingObject(error)) return undefined;
      throw error;
    }
  }
}
