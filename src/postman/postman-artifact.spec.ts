import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  PUBLIC_ROUTES,
  type PublicRouteDef,
  publicRoutePaths,
} from '@/catalog/public-routes';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { Collection, type CollectionDefinition } from 'postman-collection';

import {
  buildPostmanCollection,
  preservePostmanIds,
} from './build-postman-collection';
import { PRACTICE_V2_FOLDER_NAME } from './postman-practice-v2-requests';
import { SPEAKING_V2_FOLDER_NAME } from './postman-speaking-v2-requests';
import { WRITING_V2_FOLDER_NAME } from './postman-writing-v2-requests';

const REPO_ROOT = join(__dirname, '../..');
const COLLECTION_PATH = join(REPO_ROOT, 'aihub.postman_collection.json');
// The collection is built from the /v1 contract; the /v2 walkthrough is hand-written.
const OPENAPI_PATH = join(REPO_ROOT, 'openapi/v1.json');
const OPENAPI_V2_PATH = join(REPO_ROOT, 'openapi/v2.json');

interface PostmanEntry {
  readonly name?: string;
  readonly request?: {
    readonly auth?: { readonly type?: string };
    readonly header?: { key: string; value: string }[];
    readonly url?: { readonly path?: string[] };
  };
  readonly item?: PostmanEntry[];
}

interface PostmanCollection {
  readonly item?: PostmanEntry[];
  readonly variable?: { key: string; value: string }[];
}

function findPostmanRequest(
  items: readonly PostmanEntry[] | undefined,
  path: string,
): PostmanEntry | undefined {
  for (const entry of items ?? []) {
    if (entry.request?.url?.path?.join('/') === path) return entry;
    const child = findPostmanRequest(entry.item, path);
    if (child !== undefined) return child;
  }
  return undefined;
}

function committedCollection(): unknown {
  return JSON.parse(readFileSync(COLLECTION_PATH, 'utf8'));
}

function committedOpenApiDocument(): unknown {
  return JSON.parse(readFileSync(OPENAPI_PATH, 'utf8'));
}

function contractVersion(): string {
  const document = committedOpenApiDocument() as {
    info: { version: string };
  };
  return document.info.version;
}

describe('committed aihub.postman_collection.json', () => {
  it('matches generated OpenAPI content and preserves existing Postman IDs', async () => {
    const committed = committedCollection();
    const generated = await buildPostmanCollection(
      committedOpenApiDocument(),
      contractVersion(),
    );
    const fresh = preservePostmanIds(generated, committed);

    expect(committed).toEqual(fresh);
  });

  it('walks through every /v2 route in the OpenAPI document', () => {
    const v2 = JSON.parse(readFileSync(OPENAPI_V2_PATH, 'utf8')) as {
      paths: Record<string, unknown>;
    };
    const collection = committedCollection() as {
      item: { name: string; item?: { request?: { url?: string } }[] }[];
    };
    const folders = collection.item.filter((entry) =>
      [
        SPEAKING_V2_FOLDER_NAME,
        WRITING_V2_FOLDER_NAME,
        PRACTICE_V2_FOLDER_NAME,
      ].includes(entry.name),
    );
    // A path parameter stands for the collection variable that holds its value.
    const urls = folders
      .flatMap((folder) => folder.item ?? [])
      .map((entry) =>
        (entry.request?.url ?? '').replace(/\{\{(?:v2\w+|\$guid)\}\}/g, '{id}'),
      );

    const compatibleRoutes = (Object.values(PUBLIC_ROUTES) as PublicRouteDef[])
      .filter(
        (route) =>
          route.path.startsWith('/v1/') && route.successorPath !== undefined,
      )
      .flatMap((route) =>
        publicRoutePaths(route).map((routePath) => toOpenApiPath(routePath)),
      );
    for (const path of Object.keys(v2.paths).filter(
      (path) => !compatibleRoutes.includes(path),
    )) {
      expect(urls).toContain(`{{baseUrl}}${path.replace(/\{\w+\}/g, '{id}')}`);
    }
    expect(
      compatibleRoutes.filter((path) => Object.hasOwn(v2.paths, path)),
    ).toHaveLength(53);
  });

  it('parses as a well-formed Postman Collection v2.1 — the same check Postman itself runs on import', () => {
    expect(
      () => new Collection(committedCollection() as CollectionDefinition),
    ).not.toThrow();
  });

  it('keeps the organization invitation rate-limit handover scenario', async () => {
    const generated = JSON.stringify(
      await buildPostmanCollection(
        committedOpenApiDocument(),
        contractVersion(),
      ),
    );

    expect(generated).toContain('Organization invitation send rate limit');
    expect(generated).toContain('responds with HTTP 429');
    expect(generated).toContain('RATE_LIMITED');
  });

  it('gives the Web Session routes their own folder with a fake BFF secret', () => {
    const collection = committedCollection() as PostmanCollection;
    const folder = collection.item?.find(
      (entry) =>
        entry.name === 'Customer Web Web Sessions (server-to-server, BFF only)',
    );
    expect(folder).toBeDefined();

    expect((folder?.item ?? []).map((entry) => entry.name)).toEqual([
      'Create a Web Session from a password login',
      'Create a Web Session from a Verification Sign-in',
      'Exchange a Web Session for a User Access JWT',
      'Logout a Web Session',
    ]);

    // The real secret comes from Vault, so collection requests use a variable.
    const secret = collection.variable?.find(
      (entry) => entry.key === 'webSessionClientSecret',
    );
    expect(secret?.value).toBe(
      'REPLACE_WITH_THE_CUSTOMER_WEB_BFF_CLIENT_SECRET',
    );

    for (const entry of folder?.item ?? []) {
      expect(entry.request?.header).toContainEqual({
        key: 'X-AIHUB-Client-Secret',
        value: '{{webSessionClientSecret}}',
      });
    }
  });

  it('gives the demo-key validation request its required BFF secret placeholder', () => {
    const collection = committedCollection() as PostmanCollection;
    const validation = findPostmanRequest(
      collection.item,
      'v1/sandbox/demo/api-keys/validate',
    );

    expect(validation?.request?.header).toContainEqual({
      key: 'X-AIHUB-Client-Secret',
      value: '{{webSessionClientSecret}}',
    });
  });

  it('publishes the BFF secret, DPoP authorization and proof for self-closure', () => {
    const collection = committedCollection() as PostmanCollection;
    const closure = findPostmanRequest(
      collection.item ?? [],
      'v1/auth/close-account',
    );
    expect(closure?.request?.auth?.type).toBe('noauth');
    expect(closure?.request?.header).toContainEqual({
      key: 'X-AIHUB-Client-Secret',
      value: '{{webSessionClientSecret}}',
    });
    expect(closure?.request?.header).toContainEqual({
      key: 'Authorization',
      value: 'DPoP <web-session-user-access-jwt>',
    });
    expect(closure?.request?.header?.some(({ key }) => key === 'DPoP')).toBe(
      true,
    );
  });

  it('uses the dedicated credential variable for trial issuance', () => {
    const collection = committedCollection() as PostmanCollection;
    const trial = findPostmanRequest(
      collection.item,
      'v1/sandbox/demo/api-keys/trial',
    );

    expect(trial?.request?.auth?.type).toBe('noauth');
    expect(trial?.request?.header).toContainEqual({
      key: 'X-AIHUB-Client-Secret',
      value: '{{sandboxTrialClientSecret}}',
    });
  });

  it('keeps infrastructure health endpoints out of the generated collection', async () => {
    const generated = JSON.stringify(
      await buildPostmanCollection(
        committedOpenApiDocument(),
        contractVersion(),
      ),
    );

    expect(generated).not.toContain('/health');
    expect(generated).not.toContain('/ready');
  });
});
