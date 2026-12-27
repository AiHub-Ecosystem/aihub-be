import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Post, RequestMethod, UseGuards } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import {
  type CallerAuth,
  PUBLIC_ROUTES,
  publicRouteEntries,
} from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { routePathsFromMetadata } from '../../../test/support/fixtures/route-handler-statuses';
import {
  ADDITIONAL_OPERATION_SCOPES_METADATA,
  ApiKeyGuard,
  ApiKeyUserIdentityGuard,
  PRACTICE_CONTENT_API_KEY_SCOPES,
  PracticeContentApiKeyGuard,
  REQUIRED_API_KEY_SCOPE_METADATA,
  REQUIRED_OPERATION_METADATA,
  RequireApiKeyScope,
  SandboxApiKeyGuard,
  SandboxDemoKeyValidationGuard,
  SandboxManagementGuard,
  SandboxTrialClientGuard,
  UserAccessJwtGuard,
  WebSessionClientGuard,
} from '../../../test/support/gateway/cross-module-identity';
import { getOwnPrototypeMethod } from '../../../test/support/gateway/own-prototype-method';

type Handler = (...args: never[]) => unknown;
interface Controller_ {
  readonly prototype: object;
  readonly name: string;
}
interface ServedRoute {
  readonly controller: Controller_;
  readonly handler: Handler;
  readonly file: string;
}

const SOURCE_ROOT = join(__dirname, '../..');

function isController(value: unknown): value is Controller_ {
  return (
    typeof value === 'function' &&
    Reflect.getMetadata(PATH_METADATA, value) !== undefined
  );
}

function joinPath(prefix: string, path: string): string {
  return `/${[prefix, path]
    .join('/')
    .split('/')
    .filter((segment) => segment !== '')
    .join('/')}`;
}

/** Every `METHOD /path` a controller serves, keyed to the handler that serves it. */
function routesServedBy(controller: Controller_): Map<string, Handler> {
  const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string;
  const prototype = controller.prototype as Record<string, unknown>;
  const routes = new Map<string, Handler>();
  for (const name of Object.getOwnPropertyNames(prototype)) {
    const handler = prototype[name];
    if (typeof handler !== 'function') continue;
    const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
    const path: unknown = Reflect.getMetadata(PATH_METADATA, handler);
    if (typeof method !== 'number') continue;
    for (const routePath of routePathsFromMetadata(path)) {
      routes.set(
        `${RequestMethod[method]} ${joinPath(prefix, routePath)}`,
        handler as Handler,
      );
    }
  }
  return routes;
}

function guardsOn(target: object): unknown[] {
  const guards: unknown = Reflect.getMetadata(GUARDS_METADATA, target);
  return Array.isArray(guards) ? guards : [];
}

/**
 * The scope a handler's guard chain checks, or `undefined` when no guard in the
 * chain reads the declaration the handler carries. A scope decorator counts only
 * beside the guard that reads it (`ApiKeyUserIdentityGuard`); an operation
 * counts only beside `ApiKeyGuard`, which takes the scope from the catalog.
 */
function enforcedScopes(
  controller: Controller_,
  handler: Handler,
): readonly string[] | undefined {
  const guards = [...guardsOn(controller), ...guardsOn(handler)];
  const scope: unknown = Reflect.getMetadata(
    REQUIRED_API_KEY_SCOPE_METADATA,
    handler,
  );
  if (typeof scope === 'string' && guards.includes(ApiKeyUserIdentityGuard)) {
    return [scope];
  }
  if (guards.includes(PracticeContentApiKeyGuard)) {
    return PRACTICE_CONTENT_API_KEY_SCOPES;
  }
  const operation: unknown = Reflect.getMetadata(
    REQUIRED_OPERATION_METADATA,
    handler,
  );
  if (
    typeof operation === 'string' &&
    operation in OPERATION_CATALOG &&
    guards.includes(ApiKeyGuard)
  ) {
    const additional: unknown = Reflect.getMetadata(
      ADDITIONAL_OPERATION_SCOPES_METADATA,
      handler,
    );
    const additionalScopes: readonly unknown[] = Array.isArray(additional)
      ? additional
      : [];
    return [
      OPERATION_CATALOG[operation as keyof typeof OPERATION_CATALOG]
        .requiredScope,
      ...additionalScopes.filter(
        (scope): scope is string => typeof scope === 'string',
      ),
    ];
  }
  return undefined;
}

async function loadServedRoutes(): Promise<Map<string, ServedRoute>> {
  const files = readdirSync(SOURCE_ROOT, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.controller.ts'))
    .sort();
  const served = new Map<string, ServedRoute>();
  for (const file of files) {
    const loaded: unknown = await import(join(SOURCE_ROOT, file));
    for (const controller of Object.values(
      loaded as Record<string, unknown>,
    ).filter(isController)) {
      for (const [key, handler] of routesServedBy(controller)) {
        served.set(key, { controller, handler, file });
      }
    }
  }
  return served;
}

describe('API-key route scope enforcement', () => {
  it('has a guard chain that checks the scope every API-key route declares', async () => {
    const served = await loadServedRoutes();

    const unenforced: Record<string, string> = {};
    for (const [routeId, route] of publicRouteEntries()) {
      if (route.callerAuth !== 'api-key' || route.requiredScope === undefined) {
        continue;
      }
      const entries = compatibleRoutePaths(routeId)
        .map((path) => served.get(`${route.method} ${path}`))
        .filter((entry): entry is ServedRoute => entry !== undefined);
      const enforced = entries
        .map((entry) => enforcedScopes(entry.controller, entry.handler))
        .find((scopes): scopes is readonly string[] => scopes !== undefined);
      const expected = [route.requiredScope, ...(route.acceptedScopes ?? [])];
      if (
        enforced === undefined ||
        expected.length !== enforced.length ||
        expected.some((scope) => !enforced.includes(scope))
      ) {
        unenforced[routeId] =
          `declares ${expected.join(' or ')}, guard chain checks ${enforced?.join(' or ') ?? 'nothing'}`;
      }
    }

    expect(unenforced).toEqual({});
  });

  describe('enforcedScope', () => {
    class Unguarded {
      @Post('x')
      @RequireApiKeyScope('speaking.grade')
      run(): void {}
    }

    @UseGuards(ApiKeyUserIdentityGuard)
    class Guarded {
      @Post('x')
      @RequireApiKeyScope('speaking.grade')
      run(): void {}
    }

    it('returns scopes when the reading guard is in the chain', () => {
      expect(
        enforcedScopes(
          Guarded,
          getOwnPrototypeMethod(Guarded.prototype, 'run'),
        ),
      ).toEqual(['speaking.grade']);
    });

    it('returns nothing for a declared scope no guard reads', () => {
      expect(
        enforcedScopes(
          Unguarded,
          getOwnPrototypeMethod(Unguarded.prototype, 'run'),
        ),
      ).toBeUndefined();
    });
  });
});

interface CallerAuthExpectation {
  readonly requiredGroups: readonly (readonly unknown[])[];
  readonly allowedCredentialGuards: readonly unknown[];
}

const API_KEY_GUARDS: readonly unknown[] = [
  ApiKeyGuard,
  ApiKeyUserIdentityGuard,
  PracticeContentApiKeyGuard,
  SandboxApiKeyGuard,
];
const BFF_SECRET_GUARDS: readonly unknown[] = [
  WebSessionClientGuard,
  SandboxTrialClientGuard,
];
const REQUIRED_CREDENTIAL_GUARDS: readonly unknown[] = [
  UserAccessJwtGuard,
  ...API_KEY_GUARDS,
  ...BFF_SECRET_GUARDS,
  SandboxDemoKeyValidationGuard,
];

/** A missing key in this map fails type-check when `CallerAuth` grows. */
const EXPECTATION_BY_CALLER_AUTH = {
  bearer: {
    requiredGroups: [[UserAccessJwtGuard]],
    allowedCredentialGuards: [UserAccessJwtGuard],
  },
  none: { requiredGroups: [], allowedCredentialGuards: [] },
  'bff-client-secret': {
    // `sandbox.demo-key.trial` checks a derived BFF secret so its issuance
    // credential stays distinct from the Web Session client secret.
    requiredGroups: [BFF_SECRET_GUARDS],
    allowedCredentialGuards: BFF_SECRET_GUARDS,
  },
  'bff-api-key': {
    requiredGroups: [[WebSessionClientGuard], [SandboxDemoKeyValidationGuard]],
    allowedCredentialGuards: [
      WebSessionClientGuard,
      SandboxDemoKeyValidationGuard,
    ],
  },
  'bff-dpop': {
    requiredGroups: [[WebSessionClientGuard], [UserAccessJwtGuard]],
    allowedCredentialGuards: [WebSessionClientGuard, UserAccessJwtGuard],
  },
  'refresh-cookie': {
    // The refresh cookie is validated inside the route handler; only optional
    // BFF client detection may run beside it.
    requiredGroups: [],
    allowedCredentialGuards: [],
  },
  'api-key': {
    requiredGroups: [API_KEY_GUARDS],
    allowedCredentialGuards: API_KEY_GUARDS,
  },
} satisfies Record<CallerAuth, CallerAuthExpectation>;

function guardName(guard: unknown): string {
  return typeof guard === 'function' ? guard.name : String(guard);
}

function guardChain(controller: Controller_, handler: Handler): unknown[] {
  return [...guardsOn(controller), ...guardsOn(handler)];
}

function authMismatch(
  callerAuth: string,
  guards: readonly unknown[],
): string | undefined {
  const expectation: CallerAuthExpectation | undefined = (
    EXPECTATION_BY_CALLER_AUTH as Record<
      string,
      CallerAuthExpectation | undefined
    >
  )[callerAuth];
  if (expectation === undefined) {
    return `no expected authentication for ${callerAuth}`;
  }
  const missing = expectation.requiredGroups
    .filter((group) => !group.some((guard) => guards.includes(guard)))
    .map((group) => group.map(guardName).join(' or '));
  const forbidden = guards
    .filter(
      (guard) =>
        REQUIRED_CREDENTIAL_GUARDS.includes(guard) &&
        !expectation.allowedCredentialGuards.includes(guard),
    )
    .map(guardName);
  if (missing.length === 0 && forbidden.length === 0) return undefined;
  return [
    ...(missing.length > 0 ? [`missing ${missing.join(', ')}`] : []),
    ...(forbidden.length > 0 ? [`forbidden ${forbidden.join(', ')}`] : []),
  ].join('; ');
}

/** `none` routes must not read an authenticated caller's key or identity. */
const NONE_AUTH_READ_EXCEPTIONS: Readonly<Record<string, string>> = {};

describe('public route caller-auth parity', () => {
  it('matches every declared callerAuth to the guards the real handlers run', async () => {
    const served = await loadServedRoutes();
    const mismatches: Record<string, string> = {};
    let checked = 0;

    for (const [routeId, route] of publicRouteEntries()) {
      checked++;
      for (const path of compatibleRoutePaths(routeId)) {
        const entry = served.get(`${route.method} ${path}`);
        const key = `${routeId} ${route.method} ${path}`;
        if (entry === undefined) {
          mismatches[key] = 'no controller handler serves this path';
          continue;
        }
        const mismatch = authMismatch(
          route.callerAuth,
          guardChain(entry.controller, entry.handler),
        );
        if (mismatch !== undefined) mismatches[key] = mismatch;
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(mismatches).toEqual({});
  });

  it('keeps none routes free of required credential guards and authenticated caller context', async () => {
    const served = await loadServedRoutes();
    const violations: Record<string, string> = {};
    let checked = 0;

    for (const [routeId, route] of publicRouteEntries()) {
      if (route.callerAuth !== 'none') continue;
      checked++;
      for (const path of compatibleRoutePaths(routeId)) {
        const entry = served.get(`${route.method} ${path}`);
        if (entry === undefined) continue;
        const required = guardChain(entry.controller, entry.handler).filter(
          (guard) => REQUIRED_CREDENTIAL_GUARDS.includes(guard),
        );
        const readsAuth = /getAuthenticatedApiKey|aihubAuth|aihubIdentity/.test(
          entry.handler.toString(),
        );
        if (
          required.length > 0 ||
          (readsAuth && !Object.hasOwn(NONE_AUTH_READ_EXCEPTIONS, routeId))
        ) {
          violations[routeId] = [
            ...(required.length > 0
              ? [`required guard ${required.map(guardName).join(', ')}`]
              : []),
            ...(readsAuth ? ['reads authenticated caller context'] : []),
          ].join('; ');
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(
      Object.keys(NONE_AUTH_READ_EXCEPTIONS).filter(
        (id) => !Object.hasOwn(PUBLIC_ROUTES, id),
      ),
    ).toEqual([]);
    expect(violations).toEqual({});
  });

  it('requires SandboxManagementGuard on Identity controllers serving Organization bearer routes', async () => {
    const served = await loadServedRoutes();
    const missing: Record<string, string[]> = {};
    let checked = 0;

    for (const [routeId, route] of publicRouteEntries()) {
      if (
        route.callerAuth !== 'bearer' ||
        (route.organizationResolution !== 'path' &&
          route.organizationResolution !== 'caller')
      ) {
        continue;
      }
      checked++;
      for (const path of compatibleRoutePaths(routeId)) {
        const entry = served.get(`${route.method} ${path}`);
        if (
          entry === undefined ||
          !entry.file.startsWith('modules/identity/')
        ) {
          continue;
        }
        if (!guardsOn(entry.controller).includes(SandboxManagementGuard)) {
          (missing[entry.controller.name] ??= []).push(routeId);
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(missing).toEqual({});
  });

  it('validates the refresh cookie in the flow of each refresh-cookie route', async () => {
    const served = await loadServedRoutes();
    const missing: string[] = [];
    let checked = 0;

    for (const [routeId, route] of publicRouteEntries()) {
      if (route.callerAuth !== 'refresh-cookie') continue;
      checked++;
      const handlers = compatibleRoutePaths(routeId).map(
        (path) => served.get(`${route.method} ${path}`)?.handler,
      );
      if (
        handlers.length === 0 ||
        handlers.some(
          (handler) =>
            handler === undefined ||
            !handler.toString().includes('refreshCookieFrom'),
        )
      ) {
        missing.push(routeId);
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it('fails a deliberately mismatched caller-auth declaration and guard chain', () => {
    expect(authMismatch('bearer', [ApiKeyGuard])).toContain(
      'missing UserAccessJwtGuard',
    );
    expect(authMismatch('bearer', [ApiKeyGuard])).toContain(
      'forbidden ApiKeyGuard',
    );
    expect(authMismatch('none', [UserAccessJwtGuard])).toContain(
      'forbidden UserAccessJwtGuard',
    );
    expect(authMismatch('undeclared-auth', [])).toContain(
      'no expected authentication for undeclared-auth',
    );
  });
});
