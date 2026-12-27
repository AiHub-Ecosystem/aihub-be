import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  type ListOrganizationAuditEventsResponse,
  OrganizationAuditEventQuerySchema,
} from '@/contracts/organization/audit-event';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  READ_ORGANIZATION_AUDIT_EVENTS,
  type ReadOrganizationAuditEventsPort,
} from '@/modules/identity/audit/application/read-organization-audit-events.port';
import { SandboxManagementGuard } from '@/modules/identity/shared/presentation/sandbox-management.guard';

import { OrganizationIdPipe } from '@/modules/identity/shared/presentation/organization-id.pipe';
import { bearerRequestContext } from '@/modules/identity/shared/presentation/user-identity/bearer-request-context';
import { encodeAuditCursor } from './audit-cursor';
import { parseOrganizationAuditQuery } from './audit-event-query';

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class OrganizationAuditEventController {
  constructor(
    @Inject(READ_ORGANIZATION_AUDIT_EVENTS)
    private readonly auditEvents: ReadOrganizationAuditEventsPort,
  ) {}

  @Get(compatibleRoutePaths('organizations.auditEvents.list'))
  @HttpCode(PUBLIC_ROUTES['organizations.auditEvents.list'].successStatus)
  async list(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
  ): Promise<ListOrganizationAuditEventsResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );

    const query = parseRequestQuery(
      OrganizationAuditEventQuerySchema,
      request.query,
    );
    const { filter, after, limit } = parseOrganizationAuditQuery(
      query,
      organizationId,
    );

    const page = await this.auditEvents.read({
      context,
      userId,
      organizationId,
      filter,
      ...(after === undefined ? {} : { after }),
      limit,
    });

    return {
      data: {
        events: page.events.map((event) => ({
          event_id: event.id,
          action: event.action,
          outcome: event.outcome,
          actor_source: event.actorSource,
          target_type: event.targetType,
          target_label: event.targetLabel,
          detail: { ...event.detail },
          actor_username: event.actorUsername,
          // Named apart from `meta.request_id`: one is the act being read, the
          // other is the read itself, and they sit adjacent in one response.
          originating_request_id: event.requestId,
          occurred_at: event.occurredAt.toISOString(),
        })),
        next_cursor:
          page.next === undefined
            ? null
            : encodeAuditCursor(page.next, filter, organizationId),
      },
      meta: { request_id: requestId },
    };
  }
}
