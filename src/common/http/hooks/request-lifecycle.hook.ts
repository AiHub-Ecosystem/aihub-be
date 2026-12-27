import { operationEntries } from '@/catalog/operations/operation-id';
import { matchesPathTemplate } from '@/catalog/operations/path-template';
import { publicRouteEntries } from '@/catalog/public-routes';
import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { requestPathname } from '@/common/http/request-path';
import {
  type DisconnectableRequest,
  createClientDisconnectSignal,
} from '@/common/http/runtime/client-disconnect-signal';
import { isRecord } from '@/common/is-record';

const OPERATION_TIMEOUT_BY_PATH: ReadonlyMap<string, number> = new Map(
  operationEntries().map(([, operation]) => [
    operation.path,
    operation.timeoutMs,
  ]),
);
const OPERATION_TIMEOUTS = operationEntries().map(([, operation]) => operation);

// tsconfig.scripts.json omits exactOptionalPropertyTypes, so `'timeoutMs' in route`
// keeps `undefined` in that project while tsconfig.json narrows it to `number`.
function timedRoute(
  method: string,
  path: string,
  timeoutMs: number | undefined,
): { method: string; path: RegExp; timeoutMs: number | undefined } {
  return {
    method,
    path: new RegExp(`^${path.replace(/:[^/]+/g, '[^/]+')}$`),
    timeoutMs,
  };
}

const TIMED_ROUTES = [
  ...publicRouteEntries().flatMap(([routeId, route]) =>
    'timeoutMs' in route
      ? compatibleRoutePaths(routeId).map((path) =>
          timedRoute(route.method, path, route.timeoutMs),
        )
      : [],
  ),
  ...Object.values(WRITING_EMBED_SESSION_ROUTES).flatMap((route) =>
    'timeoutMs' in route
      ? [timedRoute(route.method, route.path, route.timeoutMs)]
      : [],
  ),
];

interface LifecycleRequest {
  readonly method: string;
  readonly url: string;
  readonly raw: DisconnectableRequest;
}

export interface RequestLifecycleState {
  readonly receivedAt: Date;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

interface LifecycleHookableInstance {
  addHook(...args: never[]): unknown;
}

const lifecycleByRequest = new WeakMap<object, RequestLifecycleState>();

export function createRequestLifecycleState(
  rawRequest: DisconnectableRequest,
  timeoutMs: number,
  onDispose: () => void = () => undefined,
): RequestLifecycleState {
  const disconnect = createClientDisconnectSignal(rawRequest);
  const receivedAt = new Date();
  const signal = AbortSignal.any([
    disconnect.signal,
    AbortSignal.timeout(timeoutMs),
  ]);
  let disposed = false;

  return {
    receivedAt,
    timeoutMs,
    signal,
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      disconnect.dispose();
      onDispose();
    },
  };
}

export function getRequestLifecycle(
  rawRequest: unknown,
): RequestLifecycleState | undefined {
  return isRecord(rawRequest) ? lifecycleByRequest.get(rawRequest) : undefined;
}

export function registerRequestLifecycle(
  instance: LifecycleHookableInstance,
): void {
  Reflect.apply(instance.addHook.bind(instance), instance, [
    'onRequest',
    (request: LifecycleRequest, _reply: unknown, done: () => void): void => {
      const path = requestPathname(request);
      const timeoutMs =
        OPERATION_TIMEOUT_BY_PATH.get(path) ??
        OPERATION_TIMEOUTS.find(
          (operation) =>
            operation.method === request.method &&
            matchesPathTemplate(operation.path, path),
        )?.timeoutMs ??
        TIMED_ROUTES.find(
          (route) => route.method === request.method && route.path.test(path),
        )?.timeoutMs;
      if (timeoutMs === undefined || !isRecord(request.raw)) {
        done();
        return;
      }

      const existing = lifecycleByRequest.get(request.raw);
      existing?.dispose();

      const state = createRequestLifecycleState(request.raw, timeoutMs, () =>
        lifecycleByRequest.delete(request.raw),
      );

      lifecycleByRequest.set(request.raw, state);
      done();
    },
  ]);

  Reflect.apply(instance.addHook.bind(instance), instance, [
    'onResponse',
    // Three parameters, not one: Fastify runs this hook chain itself and only
    // advances to the next `onResponse` hook when the previous one takes the
    // `done` callback. A one-parameter handler looks promise-style, returns
    // undefined, and silently ends the chain — so any hook registered after
    // this one, such as the Request Completion Event, would never run.
    (request: LifecycleRequest, _reply: unknown, done: () => void): void => {
      getRequestLifecycle(request.raw)?.dispose();
      done();
    },
  ]);
}
