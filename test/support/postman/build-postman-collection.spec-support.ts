import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import { buildPostmanCollection } from '@/postman/build-postman-collection';
import { publicApiMajorV1 } from '../../support/catalog/public-api-major-v1';

export interface PostmanItemGroup {
  readonly name: string;
  readonly item?: readonly PostmanItem[];
}

export interface PostmanItem {
  readonly name: string;
  readonly request?: {
    readonly url: unknown;
    readonly description?: string;
    readonly header?: readonly {
      readonly key: string;
      readonly value: string;
    }[];
    readonly auth?: unknown;
    readonly cookie?: readonly {
      readonly key: string;
      readonly value: string;
      readonly path?: string;
      readonly secure?: boolean;
      readonly httpOnly?: boolean;
    }[];
  };
  readonly event?: readonly {
    readonly script: { readonly exec: readonly string[] };
  }[];
  readonly item?: readonly PostmanItem[];
}

export async function build(): Promise<Record<string, unknown>> {
  const openApiDocument = buildOpenApiDocument(publicApiMajorV1());
  return (await buildPostmanCollection(
    openApiDocument,
    '0.0.0-test',
  )) as Record<string, unknown>;
}

export function findD1Folder(
  collection: Record<string, unknown>,
): PostmanItemGroup {
  const item = collection['item'] as readonly PostmanItemGroup[];
  const folder = item.find((entry) =>
    entry.name.startsWith('D1 handover test cases'),
  );
  if (folder === undefined) {
    throw new Error('D1 handover folder missing');
  }
  return folder;
}

export function findIdempotencyFolder(
  collection: Record<string, unknown>,
): PostmanItemGroup {
  const item = collection['item'] as readonly PostmanItemGroup[];
  const folder = item.find(
    (entry) => entry.name === 'Idempotency mode examples',
  );
  if (folder === undefined) {
    throw new Error('idempotency examples folder missing');
  }
  return folder;
}

export function findConcurrencyFolder(
  collection: Record<string, unknown>,
): PostmanItemGroup {
  const item = collection['item'] as readonly PostmanItemGroup[];
  const folder = item.find(
    (entry) => entry.name === 'Concurrency limit examples',
  );
  if (folder === undefined) {
    throw new Error('concurrency examples folder missing');
  }
  return folder;
}
