import { runInNewContext } from 'node:vm';

import { Collection, type CollectionDefinition } from 'postman-collection';

import {
  type PostmanItem,
  type PostmanItemGroup,
  build,
  findConcurrencyFolder,
  findD1Folder,
  findIdempotencyFolder,
} from '../../test/support/postman/build-postman-collection.spec-support';
import { PRACTICE_V2_FOLDER_NAME } from './postman-practice-v2-requests';

describe('buildPostmanCollection', () => {
  it('opens Practice Content details using authenticated list ids', async () => {
    const collection = await build();
    const folders = collection['item'] as readonly PostmanItemGroup[];
    const requests = folders.find(
      (folder) => folder.name === PRACTICE_V2_FOLDER_NAME,
    )?.item;
    if (requests === undefined)
      throw new Error('Expected Practice Content requests');
    for (const request of requests) {
      expect(request.request?.header).toContainEqual({
        key: 'X-API-Key',
        value: '{{apiKey}}',
      });
    }
    const variables = new Map<string, number>();
    for (const [index, id, variable] of [
      [0, 4, 'v2ListeningTestId'],
      [1, 32, 'v2ReadingTestId'],
    ] as const) {
      const script = requests[index]?.event?.[0]?.script.exec.join('\n');
      if (script === undefined)
        throw new Error('Expected list response script');
      for (const tests of [[{ id }], []]) {
        runInNewContext(script, {
          pm: {
            test: () => undefined,
            response: { json: () => ({ data: { tests } }) },
            collectionVariables: {
              set: (key: string, value: number) => variables.set(key, value),
            },
          },
        });
      }
      expect(variables.get(variable)).toBe(id);
      expect(requests[index + 2]?.request?.url).toContain(`{{${variable}}}`);
    }
  });

  it('parses as a well-formed Postman Collection v2.1, the same check Postman itself runs on import', async () => {
    const collection = await build();

    expect(
      () => new Collection(collection as CollectionDefinition),
    ).not.toThrow();
  });

  it('declares baseUrl and apiKey as collection variables', async () => {
    const collection = await build();
    const variables = collection['variable'] as readonly {
      key: string;
      value: string;
    }[];
    const names = variables.map((v) => v.key);

    expect(names).toContain('baseUrl');
    expect(names).toContain('apiKey');
    expect(names).toContain('refreshToken');
    expect(
      variables.find((variable) => variable.key === 'baseUrl')?.value,
    ).toBe('https://api.aihubproduction.com');
  });

  it('represents refresh and logout credentials as a Postman cookie, not a header', async () => {
    const collection = await build();
    const items = collection['item'] as readonly PostmanItem[];
    const refresh = items.find(
      (item) =>
        item.name === 'Rotate a refresh session and issue a User Access JWT',
    );
    const logout = items.find(
      (item) => item.name === 'Revoke the current refresh session',
    );

    for (const item of [refresh, logout]) {
      expect(item?.request?.auth).toBeUndefined();
      expect(item?.request?.header).not.toContainEqual(
        expect.objectContaining({ key: '__Host-aihub_refresh' }),
      );
      expect(item?.request?.cookie).toContainEqual({
        key: '__Host-aihub_refresh',
        value: '{{refreshToken}}',
        path: '/',
        secure: true,
        httpOnly: true,
      });
    }
  });

  it('includes unauthenticated local-auth requests from the OpenAPI contract', async () => {
    const collection = await build();
    const items = collection['item'] as readonly PostmanItemGroup[];
    const names = items.map((item) => item.name);

    expect(names).toEqual(
      expect.arrayContaining([
        'Register a local AIHUB account',
        'Verify a local account email address',
        'Request a verification email resend',
        'Request a password reset email',
        'Reset a local account password',
      ]),
    );
  });

  async function verificationScript(): Promise<string> {
    const collection = await build();
    const items = collection['item'] as readonly PostmanItem[];
    const folder = items.find(
      (item) =>
        item.name === 'Customer Web Web Sessions (server-to-server, BFF only)',
    );
    const script = folder?.item?.find(
      (item) =>
        item.name === 'Create a Web Session from a Verification Sign-in',
    )?.event?.[0]?.script.exec;
    if (script === undefined)
      throw new Error('BFF verification script missing');
    return script.join('\n');
  }

  function runVerificationScript(
    script: string,
    code: number,
    payload: string,
  ): void {
    runInNewContext(
      script,
      {
        pm: {
          response: {
            code,
            json: () => JSON.parse(payload) as unknown,
            text: () => payload,
          },
          test: (_name: string, test: () => void) => test(),
          expect: (value: unknown) => ({
            to: {
              be: {
                oneOf: (accepted: readonly unknown[]) =>
                  expect(accepted).toContain(value),
                a: (type: string) => expect(typeof value).toBe(type),
              },
              eql: (expected: unknown) => expect(value).toEqual(expected),
            },
          }),
        },
      },
      { timeout: 1_000 },
    );
  }

  it.each([
    [
      201,
      JSON.stringify({
        data: {
          web_session_token: 'opaque-token',
          expires_at: '2026-11-07T00:00:00.000Z',
        },
      }),
    ],
    [204, ''],
  ])(
    'executes the generated BFF verification test for accepted status %i',
    async (code, payload) => {
      const script = await verificationScript();
      expect(() => runVerificationScript(script, code, payload)).not.toThrow();
    },
  );

  it.each([
    [200, '{}', 'toContain'],
    [400, '{"error":{"code":"AUTH_VERIFICATION_TOKEN_INVALID"}}', 'toContain'],
    [201, '{"data":{}}', 'toBe'],
    [204, '{"data":{"web_session_token":"unexpected"}}', 'toEqual'],
  ])(
    'fails the generated BFF verification test for invalid response %i %s',
    async (code, payload, message) => {
      const script = await verificationScript();
      expect(() => runVerificationScript(script, code, payload)).toThrow(
        message,
      );
    },
  );

  it('documents saved identity readiness without exposing JWKS configuration', async () => {
    const collection = await build();
    const items = collection['item'] as readonly PostmanItem[];
    const roster = items.find(
      (item) => item.name === 'List the authenticated user organization roster',
    );
    const script = roster?.event?.[0]?.script.exec.join('\n') ?? '';

    expect(roster?.request?.description).toContain('entitlement names');
    expect(roster?.request?.description).toContain(
      'does not probe the JWKS source',
    );
    expect(script).toContain('organization.entitlements');
    expect(script).toContain("typeof value === 'string'");
    expect(script).toContain('organization.identity_configured');
    expect(script).toContain("property('jwks_url')");
  });

  it('has 17 D1 handover test cases including the post-freeze issue #156 case', async () => {
    const collection = await build();
    const folder = findD1Folder(collection);

    expect(folder.item).toHaveLength(17); // 2 happy-path sub-cases + items 2-16
  });

  it('grades with a Declared User ID for an Organization without identity configuration', async () => {
    const collection = await build();
    const folder = findD1Folder(collection);
    const scenario = folder.item?.find(
      (item) =>
        item.name ===
        '16. Declared User ID for an Organization without identity configuration',
    );
    const headers = scenario?.request?.header ?? [];
    const script = scenario?.event?.[0]?.script.exec.join('\n') ?? '';
    const variables = collection['variable'] as readonly { key: string }[];

    expect(variables.map((variable) => variable.key)).toEqual(
      expect.arrayContaining(['declaredIdentityApiKey', 'declaredUserId']),
    );
    expect(variables.map((variable) => variable.key)).not.toContain(
      'identityConfigRequiredApiKey',
    );
    expect(scenario?.request?.url).toBe(
      '{{baseUrl}}/v1/ielts/writing/task1/grade',
    );
    expect(headers).toContainEqual({
      key: 'X-API-Key',
      value: '{{declaredIdentityApiKey}}',
    });
    expect(headers).toContainEqual({
      key: 'X-User-Identity',
      value: '{{declaredUserId}}',
    });
    expect(script).toContain('responds with HTTP 200');
    expect(script).not.toContain('IDENTITY_CONFIG_REQUIRED');
  });

  it('names internal metering on every deferred telemetry case', async () => {
    const collection = await build();
    const folder = findD1Folder(collection);
    const blocked = (folder.item ?? []).filter((item) =>
      item.name.includes('BLOCKED'),
    );

    expect(blocked).toHaveLength(2); // items 13, 14

    for (const item of blocked) {
      const exec = item.event?.[0]?.script.exec.join('\n') ?? '';
      expect(exec).toMatch(/metering/);
    }
  });

  it('sends the user identity on user-scoped grading scenarios and checks a missing one', async () => {
    const collection = await build();
    const folder = findD1Folder(collection);
    const task1Grade = folder.item?.find(
      (item) => item.name === '1a. Valid request routes to Task 1 grading',
    );
    const missingIdentity = folder.item?.find(
      (item) => item.name === '7. User-scoped operation missing User Identity',
    );

    expect(task1Grade?.request?.header).toContainEqual({
      key: 'X-User-Identity',
      value: '{{userIdentity}}',
    });
    expect(missingIdentity?.event?.[0]?.script.exec.join('\n')).toContain(
      'USER_IDENTITY_REQUIRED',
    );
  });

  it('includes the required idempotency examples', async () => {
    const collection = await build();
    const folder = findIdempotencyFolder(collection);

    expect(folder.item).toHaveLength(2);
    expect(folder.item?.map((item) => item.name)).toEqual([
      'Task 2 grading replays a completed result',
      'Task 2 grading rejects a conflicting payload',
    ]);

    const conflict = folder.item?.[1];
    expect(conflict?.event?.[0]?.script.exec.join('\n')).toContain(
      'IDEMPOTENCY_CONFLICT',
    );
  });

  it('includes a reachable CONCURRENCY_LIMIT handover scenario', async () => {
    const collection = await build();
    const folder = findConcurrencyFolder(collection);

    expect(folder.item).toHaveLength(1);
    expect(folder.item?.[0]?.request?.url).toBe(
      '{{baseUrl}}/v1/ielts/writing/task1/grade',
    );
    expect(folder.item?.[0]?.event?.[0]?.script.exec.join('\n')).toContain(
      'CONCURRENCY_LIMIT',
    );
  });
});
