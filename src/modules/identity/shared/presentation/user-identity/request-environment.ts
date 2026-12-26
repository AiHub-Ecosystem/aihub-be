import type { FastifyRequest } from 'fastify';

import { AppError } from '@/common/errors/app-error';
import {
  AIHUB_ENVIRONMENT,
  type AihubEnvironment,
} from '@/common/request-context/aihub-environment';
import { PUBLIC_API_SERVERS } from '@/config/runtime-configuration';
import type { RequestEnvironmentConfig } from '@/modules/identity/shared/application/request-environment-config.port';

export type { AihubEnvironment } from '@/common/request-context/aihub-environment';
export type { RequestEnvironmentConfig } from '@/modules/identity/shared/application/request-environment-config.port';

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, '');
}

function configuredHosts(
  config: RequestEnvironmentConfig,
): ReadonlyMap<string, AihubEnvironment> {
  const scope = config.AIHUB_RUNTIME_DATABASE_SCOPE;
  const hosts = new Map<string, AihubEnvironment>();

  if (scope === 'sandbox') {
    for (const server of PUBLIC_API_SERVERS) {
      if (server.environment === AIHUB_ENVIRONMENT.sandbox) {
        hosts.set(server.hostname, server.environment);
      }
    }
    const sandboxHost = config.AIHUB_SANDBOX_HOST;
    if (sandboxHost !== undefined) {
      const hostname = normalizeHostname(sandboxHost);
      if (hostname.length > 0) {
        hosts.set(hostname, AIHUB_ENVIRONMENT.sandbox);
      }
    }
    return hosts;
  }

  for (const server of PUBLIC_API_SERVERS) {
    if (server.environment === AIHUB_ENVIRONMENT.production) {
      hosts.set(server.hostname, server.environment);
    }
  }
  const productionHost = config.AIHUB_PRODUCTION_HOST;
  if (productionHost !== undefined) {
    const hostname = normalizeHostname(productionHost);
    if (hostname.length > 0) {
      hosts.set(hostname, AIHUB_ENVIRONMENT.production);
    }
  }
  const stagingHost = config.AIHUB_STAGING_HOST;
  if (stagingHost !== undefined) {
    const hostname = normalizeHostname(stagingHost);
    if (hostname.length > 0) {
      hosts.set(hostname, AIHUB_ENVIRONMENT.staging);
    }
  }
  const devHost = config.AIHUB_DEVELOPMENT_HOST;
  if (devHost !== undefined) {
    const hostname = normalizeHostname(devHost);
    if (hostname.length > 0) {
      hosts.set(hostname, AIHUB_ENVIRONMENT.development);
    }
  }
  return hosts;
}

function hostnameFromHostHeader(request: FastifyRequest): string {
  const host = request.headers.host;
  if (host === undefined) return '';

  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '');
    return normalizeHostname(hostname);
  } catch {
    return '';
  }
}

export function resolveAihubEnvironment(
  request: FastifyRequest,
  config: RequestEnvironmentConfig,
): AihubEnvironment {
  const hostname = hostnameFromHostHeader(request);
  const publicEnvironment = configuredHosts(config).get(hostname);
  if (publicEnvironment !== undefined) return publicEnvironment;

  if (
    config.AIHUB_RUNTIME_DATABASE_SCOPE === 'production' &&
    LOCAL_HOSTNAMES.has(hostname) &&
    (config.NODE_ENV === 'development' || config.NODE_ENV === 'test')
  ) {
    return AIHUB_ENVIRONMENT.development;
  }

  throw new AppError({
    code: 'ENVIRONMENT_NOT_ALLOWED',
    message: 'Request host is not bound to an AIHUB environment',
    retryable: false,
  });
}

/**
 * The Organization the unauthenticated development bypass presents. It carries
 * the issued org_ form so the dispatch boundary's Organization check holds
 * for the local demo too (#1866).
 */
export const LOCAL_DEVELOPMENT_ORGANIZATION_ID = 'org_local-development';

export function isLocalAuthBypassEnabled(
  config: RequestEnvironmentConfig,
): boolean {
  return (
    (config.NODE_ENV === 'development' || config.NODE_ENV === 'test') &&
    config.AIHUB_ALLOW_UNAUTHENTICATED_DEV
  );
}
