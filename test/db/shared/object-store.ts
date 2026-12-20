import {
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

import { isRecord } from '@/common/is-record';
import { createSeaweedFsS3Client } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';

/**
 * A real S3-compatible object store for the database lane.
 *
 * The lane's Postgres and Redis come from `docker-compose.yml`; object
 * storage is the same SeaweedFS the deployment uses, started separately and
 * named by `OBJECT_STORE_TEST_ENDPOINT` (see docs/agents/verification.md).
 * Specs that need it are skipped when the variable is unset, never faked.
 */
export const OBJECT_STORE_ENDPOINT = process.env['OBJECT_STORE_TEST_ENDPOINT'];
export const OBJECT_STORE_BUCKETS = {
  chartStaging: 'aihub-writing-chart-staging',
  chartPublic: 'aihub-writing-charts',
  audioProduction: 'aihub-speaking-recordings',
  audioSandbox: 'aihub-sandbox-speaking-recordings',
} as const;
const OBJECT_STORE_ACCESS_KEY =
  process.env['OBJECT_STORE_TEST_ACCESS_KEY'] ?? 'admin';
const OBJECT_STORE_SECRET_KEY =
  process.env['OBJECT_STORE_TEST_SECRET_KEY'] ?? 'admin';

/** Runs the specs only when the lane has a real object store. */
export const describeWithObjectStore =
  OBJECT_STORE_ENDPOINT === undefined ? describe.skip : describe;

export interface StoreTarget {
  readonly host: string;
  readonly port: number;
}

/**
 * The production SeaweedFS client, signed for the real origin and sent to
 * the lane's store. The factory accepts only the production endpoint, so the
 * transport is rerouted exactly as test/integration/object-storage-deadlines
 * does, without relaxing the allowlist. Requests are path-style, so the
 * target's host is all the routing they need.
 */
export function objectStoreClient(): S3Client {
  if (OBJECT_STORE_ENDPOINT === undefined) {
    throw new Error('OBJECT_STORE_TEST_ENDPOINT is not set');
  }
  const url = new URL(OBJECT_STORE_ENDPOINT);
  return objectStoreClientAt({
    host: url.hostname,
    port: Number(
      url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : url.port,
    ),
  });
}

/**
 * The same real client aimed at another host and port. A spec uses a closed
 * port to model an unavailable store without faking an adapter.
 */
export function objectStoreClientAt(target: StoreTarget): S3Client {
  const client = createSeaweedFsS3Client({
    credentials: {
      accessKeyId: OBJECT_STORE_ACCESS_KEY,
      secretAccessKey: OBJECT_STORE_SECRET_KEY,
    },
    workload: 'operator',
  });
  if (client === undefined) throw new Error('object store client missing');
  client.middlewareStack.add(
    (next) => async (args) => {
      if (isRecord(args.request)) {
        Object.assign(args.request, {
          protocol: 'http:',
          hostname: target.host,
          port: target.port,
        });
      }
      return next(args);
    },
    { step: 'build', name: 'localObjectStore' },
  );
  return client;
}

/** Creates every bucket the erasure steps may write to, ignoring ones that exist. */
export async function ensureBuckets(
  client: S3Client,
  buckets: readonly string[],
): Promise<void> {
  for (const bucket of buckets) {
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch (error) {
      if (
        !['BucketAlreadyOwnedByYou', 'BucketAlreadyExists'].includes(
          (error as { name?: string }).name ?? '',
        )
      ) {
        throw error;
      }
    }
  }
}

export async function putObject(
  client: S3Client,
  bucket: string,
  key: string,
  body: string,
): Promise<void> {
  await client.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }),
  );
}

export async function objectExists(
  client: S3Client,
  bucket: string,
  key: string,
): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error) {
    if (
      ['NotFound', 'NoSuchKey'].includes(
        (error as { name?: string }).name ?? '',
      )
    ) {
      return false;
    }
    throw error;
  }
}

/** Removes one key if present, so a rerun starts from the same state. */
export async function deleteObjectIfPresent(
  client: S3Client,
  bucket: string,
  key: string,
): Promise<void> {
  if (await objectExists(client, bucket, key)) {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }
}
