import type { S3Client } from '@aws-sdk/client-s3';

import { isRecord } from '@/common/is-record';

export interface LocalStoreTarget {
  readonly host: string;
  readonly port: number;
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];

/**
 * Points a real S3 client's transport at a local S3-compatible store.
 *
 * The client is still built through its production factory, so the endpoint
 * allowlist, signing and bulkhead stay exactly as deployed; only where the
 * request is sent changes. The target must be loopback over plain HTTP: the
 * buckets carry the deployed names, so a non-local target could write or
 * delete real objects.
 */
export function routeS3TransportToLocalStore(
  client: S3Client,
  target: LocalStoreTarget,
  middlewareName = 'localStorageStub',
): S3Client {
  const hostname = target.host.replace(/^\[|\]$/gu, '').toLowerCase();
  if (!LOOPBACK_HOSTS.includes(hostname)) {
    throw new Error(
      `A local object store must be loopback, not ${target.host}`,
    );
  }
  if (
    !Number.isInteger(target.port) ||
    target.port < 1 ||
    target.port > 65_535
  ) {
    throw new Error(`A local object store needs a port, not ${target.port}`);
  }
  client.middlewareStack.add(
    (next) => async (args) => {
      if (isRecord(args.request)) {
        Object.assign(args.request, {
          protocol: 'http:',
          hostname,
          port: target.port,
        });
      }
      return next(args);
    },
    { step: 'build', name: middlewareName },
  );
  return client;
}
