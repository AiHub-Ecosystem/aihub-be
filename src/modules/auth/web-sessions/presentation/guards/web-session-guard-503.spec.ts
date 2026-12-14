import { AppModule } from '@/app.module';
import { PUBLIC_ROUTES, publicRouteEntries } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { isRecord } from '@/common/is-record';
import { MfaController } from '@/modules/auth/mfa/presentation/mfa.controller';
import { WebSessionController } from '@/modules/auth/web-sessions/presentation/web-session/web-session.controller';
import { SandboxDemoKeyValidationController } from '@/modules/identity/user-assertions/presentation/sandbox-demo-key-validation.controller';
import { RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { routePathsFromMetadata } from '../../../../../../test/support/fixtures/route-handler-statuses';
import {
  OptionalWebSessionClientGuard,
  WebSessionClientGuard,
} from './web-session-client.guard';

const WEB_SESSION_GUARDS: readonly unknown[] = [
  WebSessionClientGuard,
  OptionalWebSessionClientGuard,
];

type Controller = new (...args: never[]) => object;

function listOf(key: string, target: object): readonly unknown[] {
  const list: unknown = Reflect.getMetadata(key, target);
  return Array.isArray(list) ? list : [];
}

/** Every controller reachable from `root` through module imports. */
function controllersOf(
  root: unknown,
  seen = new Set<unknown>(),
): Set<Controller> {
  const found = new Set<Controller>();
  const module = isRecord(root) && 'module' in root ? root['module'] : root;
  if (typeof module !== 'function' || seen.has(module)) return found;
  seen.add(module);

  for (const controller of listOf(MODULE_METADATA.CONTROLLERS, module)) {
    found.add(controller as Controller);
  }
  for (const imported of listOf(MODULE_METADATA.IMPORTS, module)) {
    for (const controller of controllersOf(imported, seen)) {
      found.add(controller);
    }
  }
  return found;
}

/** Route ids of the controller's handlers that run a Web Session client guard. */
function guardedRouteIds(controller: Controller): string[] {
  const classGuards = listOf(GUARDS_METADATA, controller);
  const ids: string[] = [];

  for (const name of Object.getOwnPropertyNames(controller.prototype)) {
    const handler = Object.getOwnPropertyDescriptor(controller.prototype, name)
      ?.value as object | undefined;
    if (typeof handler !== 'function') continue;
    const path: unknown = Reflect.getMetadata(PATH_METADATA, handler);
    const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
    if (typeof method !== 'number') continue;
    const guards = [...classGuards, ...listOf(GUARDS_METADATA, handler)];
    if (!guards.some((guard) => WEB_SESSION_GUARDS.includes(guard))) continue;

    for (const routePath of routePathsFromMetadata(path)) {
      const [id] =
        publicRouteEntries().find(
          ([routeId, route]) =>
            compatibleRoutePaths(routeId).includes(routePath) &&
            Number(RequestMethod[route.method]) === method,
        ) ?? [];
      if (id === undefined) {
        throw new Error(`No catalogue route for ${routePath}`);
      }
      ids.push(id);
    }
  }
  return ids;
}

describe('routes behind the Web Session client guard', () => {
  const guarded = new Map(
    [...controllersOf(AppModule)].map((controller) => [
      controller,
      guardedRouteIds(controller),
    ]),
  );

  it('finds the controllers that run the guard', () => {
    for (const controller of [
      MfaController,
      WebSessionController,
      SandboxDemoKeyValidationController,
    ]) {
      expect(guarded.get(controller)?.length).toBeGreaterThan(0);
    }
  });

  it('publishes 503 for each guarded route (#934)', () => {
    const missing = [...guarded.values()].flat().filter((id) => {
      const { errorStatuses } = PUBLIC_ROUTES[id as keyof typeof PUBLIC_ROUTES];
      return Array.isArray(errorStatuses) && !errorStatuses.includes(503);
    });

    expect(missing).toEqual([]);
  });
});
