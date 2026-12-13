import { isRecord } from '@/common/is-record';
import {
  Controller,
  Get,
  HttpStatus,
  Inject,
  NotFoundException,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
} from '@nestjs/terminus';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  READINESS_PROBES,
  RUNTIME_TIER_REPORT,
  type ReadinessProbe,
  type RuntimeTierReport,
} from './readiness-probes';

const READINESS_TIMEOUT_MS = 1_000;

// The socket peer, not `request.ip`: a proxy-aware IP can be changed by a
// forwarded-for header, while the peer of a connection that came through the
// reverse proxy is the proxy and never loopback.
const LOOPBACK_PEERS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
]);

function safeDependencies(
  details: Readonly<Record<string, unknown>>,
): Readonly<Record<string, 'up' | 'down'>> {
  return Object.fromEntries(
    Object.entries(details).map(([name, value]) => [
      name,
      isRecord(value) && value['status'] === 'up' ? 'up' : 'down',
    ]),
  );
}

@Controller()
export class HealthController {
  constructor(
    private readonly healthCheck: HealthCheckService,
    private readonly healthIndicator: HealthIndicatorService,
    @Inject(READINESS_PROBES)
    private readonly readinessProbes: readonly ReadinessProbe[],
    @Inject(RUNTIME_TIER_REPORT)
    private readonly tierReport: RuntimeTierReport,
  ) {}

  @Get('health')
  getHealth(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  @HealthCheck({ swaggerDocumentation: false })
  async getReadiness(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{
    readonly status: 'ok' | 'error';
    readonly runtimeTier: 'production' | 'sandbox';
    readonly database: string | null;
    readonly dependencies: Readonly<Record<string, 'up' | 'down'>>;
  }> {
    // Dependency state is for host-local monitoring (`docker exec`), and every
    // call runs live Postgres and Redis queries. Answering only loopback keeps it
    // private without relying on a reverse-proxy rule the repository cannot see.
    if (!LOOPBACK_PEERS.has(request.raw.socket.remoteAddress ?? '')) {
      throw new NotFoundException();
    }

    const checks = this.readinessProbes.map((probe) =>
      this.healthIndicator
        .check(probe.name)
        .attempt(async () => probe.check(READINESS_TIMEOUT_MS))
        .withTimeout(READINESS_TIMEOUT_MS),
    );

    // A failed lookup reports no name rather than a reason: the driver's error
    // can carry the host and user, and runtime-postgres already reports down.
    // Bounded like the dependency checks: a connection stuck in session
    // verification must not hold the probe open.
    let timer: NodeJS.Timeout | undefined;
    const database = Promise.race([
      this.tierReport.currentDatabase(READINESS_TIMEOUT_MS),
      new Promise<null>((resolve) => {
        timer = setTimeout(resolve, READINESS_TIMEOUT_MS, null);
      }),
    ])
      .catch(() => null)
      .finally(() => clearTimeout(timer));

    try {
      const result = await this.healthCheck.check(checks);
      return {
        status: 'ok',
        runtimeTier: this.tierReport.tier,
        database: await database,
        dependencies: safeDependencies(result.details),
      };
    } catch (error) {
      if (!(error instanceof ServiceUnavailableException)) {
        throw error;
      }

      reply.status(HttpStatus.SERVICE_UNAVAILABLE);
      const response = error.getResponse();
      const details =
        isRecord(response) && isRecord(response['details'])
          ? response['details']
          : {};
      return {
        status: 'error',
        runtimeTier: this.tierReport.tier,
        database: await database,
        dependencies: safeDependencies(details),
      };
    }
  }
}
