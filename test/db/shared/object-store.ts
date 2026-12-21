import {
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

import { createSeaweedFsS3Client } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';
import {
  type LocalStoreTarget,
  routeS3TransportToLocalStore,
} from '../../../test/support/s3/route-s3-transport';

/**
 * A real S3-compatible object store for the database lane.
 *
 * The lane's Postgres and Redis come from `docker-compose.yml`; object
 * storage is the same SeaweedFS the deployment uses, started separately and
 * named by `OBJECT_STORE_TEST_ENDPOINT` (see docs/agents/verification.md).
 * Locally, specs that need it are skipped when the variable is unset, never
 * faked; in CI a missing store fails them, because the workflow provides one.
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

function ciWithoutObjectStore(): boolean {
  if (process.env['CI'] !== 'true') {
    return false;
  }
  if (OBJECT_STORE_ENDPOINT !== undefined) return false;
  // The CI database job starts a SeaweedFS service; skipping there would
  // hide a broken service instead of failing on it.
  throw new Error(
    'CI runs the object-store specs, but OBJECT_STORE_TEST_ENDPOINT is unset',
  );
}

/** Runs the specs only when the lane has a real object store. */
export const describeWithObjectStore =
  OBJECT_STORE_ENDPOINT === undefined && !ciWithoutObjectStore()
    ? describe.skip
    : describe;

/**
 * The production SeaweedFS client, signed for the real origin and sent to
 * the lane's store. The factory accepts only the production endpoint, so the
 * transport is rerouted by the shared helper, without relaxing the allowlist
 * (S1: the target must be loopback over plain HTTP).
 */
export function objectStoreClient(): S3Client {
  if (OBJECT_STORE_ENDPOINT === undefined) {
    throw new Error('OBJECT_STORE_TEST_ENDPOINT is not set');
  }
  const url = new URL(OBJECT_STORE_ENDPOINT);
  if (url.protocol !== 'http:') {
    throw new Error(
      `OBJECT_STORE_TEST_ENDPOINT must be plain http to a loopback store, not ${url.protocol}`,
    );
  }
  return objectStoreClientAt({
    host: url.hostname,
    port: Number(url.port === '' ? 80 : url.port),
  });
}

/**
 * The same real client aimed at another host and port. A spec uses a closed
 * port to model an unavailable store without faking an adapter.
 */
export function objectStoreClientAt(target: LocalStoreTarget): S3Client {
  const client = createSeaweedFsS3Client({
    credentials: {
      accessKeyId: OBJECT_STORE_ACCESS_KEY,
      secretAccessKey: OBJECT_STORE_SECRET_KEY,
    },
    workload: 'operator',
  });
  if (client === undefined) throw new Error('object store client missing');
  return routeS3TransportToLocalStore(client, target, 'localObjectStore');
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
