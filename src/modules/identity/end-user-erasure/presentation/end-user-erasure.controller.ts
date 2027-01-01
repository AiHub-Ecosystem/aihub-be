import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { AppError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  type GetEndUserErasureResponse,
  StartEndUserErasureRequestSchema,
  type StartEndUserErasureResponse,
} from '@/contracts/organization/end-user-erasure';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  ORGANIZATION_MEMBERSHIP,
  type OrganizationMembershipPort,
  forbidden,
  requireOrganizationManager,
} from '@/modules/identity/membership/public/organization-admission';
import {
  OrganizationIdPipe,
  SandboxManagementGuard,
  bearerRequestContext,
} from '@/modules/identity/public/organization-management-http';
import {
  END_USER_ERASURE_REQUESTS,
  type EndUserErasureRequestsPort,
} from '@/modules/privacy/application/end-user-erasure-requests.port';

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class EndUserErasureController {
  constructor(
    @Inject(END_USER_ERASURE_REQUESTS)
    private readonly erasures: EndUserErasureRequestsPort,
    @Inject(ORGANIZATION_MEMBERSHIP)
    private readonly membership: OrganizationMembershipPort,
  ) {}

  @Post(compatibleRoutePaths('organizations.endUserErasures.start'))
  @HttpCode(PUBLIC_ROUTES['organizations.endUserErasures.start'].successStatus)
  async start(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Body() body: unknown,
  ): Promise<StartEndUserErasureResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    await requireOrganizationManager(
      this.membership,
      { context, userId, organizationId },
      'Organization manager access is required',
    );
    const input = parseRequestBody(
      StartEndUserErasureRequestSchema,
      body,
      request,
    );
    const reference = input.reference.trim();
    if (reference.length === 0) {
      throw invalidRequest();
    }
    const result = await this.erasures.startForOrganization({
      organizationId,
      endUserId: input.end_user_id,
      reference,
      actorUserId: userId,
      requestId,
      occurredAt: context.receivedAt,
    });
    if (result.kind === 'caller_not_authorized') {
      throw forbidden('Organization manager access is required');
    }
    return {
      data: {
        operation_id: result.operationId,
        status: result.status,
        created: result.created,
        created_at: result.createdAt.toISOString(),
      },
      meta: { request_id: requestId },
    };
  }

  @Get(compatibleRoutePaths('organizations.endUserErasures.get'))
  @HttpCode(PUBLIC_ROUTES['organizations.endUserErasures.get'].successStatus)
  async get(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Param('operationId') operationId: string,
  ): Promise<GetEndUserErasureResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    await requireOrganizationManager(
      this.membership,
      { context, userId, organizationId },
      'Organization manager access is required',
    );
    const operation = await this.erasures.findForOrganization(
      organizationId,
      operationId,
    );
    if (operation === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        message: 'End-user erasure operation was not found',
        retryable: false,
      });
    }
    return {
      data: {
        operation_id: operation.operationId,
        status: operation.status,
        created_at: operation.createdAt.toISOString(),
        updated_at: operation.updatedAt.toISOString(),
        completed_at: operation.completedAt?.toISOString() ?? null,
        steps: operation.steps.map((step) => ({
          environment: step.environment,
          step: step.stepName,
          status: step.status,
          updated_at: step.updatedAt.toISOString(),
        })),
      },
      meta: { request_id: requestId },
    };
  }
}
