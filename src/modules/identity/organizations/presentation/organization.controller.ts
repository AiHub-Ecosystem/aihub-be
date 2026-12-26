import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { recordLegalAcceptanceOmitted } from '@/common/observability/metrics/legal-acceptance-omitted-metric';
import {
  type CreateOrganizationRequest,
  CreateOrganizationRequestSchema,
  type CreateOrganizationResponse,
  type RenameOrganizationRequest,
  RenameOrganizationRequestSchema,
  type RenameOrganizationResponse,
} from '@/contracts/organization/organization';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import { resolveIdempotencyKey } from '@/modules/idempotency/public/idempotency-key';
import { ORGANIZATION_CREATE_OPERATION } from '@/modules/idempotency/public/idempotency-operation';
import type { CreatedOrganization } from '@/modules/identity/organizations/application/create-organization';
import {
  CREATE_ORGANIZATION,
  type CreateOrganizationPort,
} from '@/modules/identity/organizations/application/create-organization.port';
import {
  RENAME_ORGANIZATION,
  type RenameOrganizationPort,
} from '@/modules/identity/organizations/application/rename-organization.port';
import { SandboxManagementGuard } from '@/modules/identity/shared/presentation/sandbox-management.guard';

import { OrganizationIdPipe } from '@/modules/identity/shared/presentation/organization-id.pipe';
import { bearerRequestContext } from '@/modules/identity/shared/presentation/user-identity/bearer-request-context';

function decodeOrganizationReplay(value: unknown): CreatedOrganization {
  if (!isRecord(value)) {
    throw internalError('stored organization replay is invalid');
  }
  const { organizationId, name, status, role } = value;
  if (
    typeof organizationId !== 'string' ||
    typeof name !== 'string' ||
    status !== 'active' ||
    role !== 'owner'
  ) {
    throw internalError('stored organization replay is invalid');
  }
  return { organizationId, name, status, role };
}

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class OrganizationController {
  constructor(
    @Inject(CREATE_ORGANIZATION)
    private readonly createOrganization: CreateOrganizationPort,
    @Inject(IDEMPOTENCY_SERVICE)
    private readonly idempotency: IdempotencyServicePort,
    @Inject(RENAME_ORGANIZATION)
    private readonly renameOrganization: RenameOrganizationPort,
  ) {}

  @Post(compatibleRoutePaths('organizations.create'))
  @HttpCode(PUBLIC_ROUTES['organizations.create'].successStatus)
  async create(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CreateOrganizationResponse> {
    const { context, requestId, userId } = bearerRequestContext(request);

    const requested: CreateOrganizationRequest = parseRequestBody(
      CreateOrganizationRequestSchema,
      body,
      request,
    );
    const name = requested.name.trim();
    if (requested.terms_of_service_version === undefined)
      recordLegalAcceptanceOmitted('organizations_create');

    const idempotencyKey = resolveIdempotencyKey(
      ORGANIZATION_CREATE_OPERATION,
      request.headers['idempotency-key'],
    );
    // An Account Idempotency Scope: no Organization exists to scope it to.
    const execution = await this.idempotency.execute(
      {
        organizationId: null,
        operation: ORGANIZATION_CREATE_OPERATION,
        scope: 'management',
        actorId: userId,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        requestBody: {
          name,
          ...(requested.terms_of_service_version === undefined
            ? {}
            : { terms_of_service_version: requested.terms_of_service_version }),
        },
        requestId,
        timeoutMs: 5_000,
        responseStatus: 201,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
      },
      async (workContext) =>
        this.createOrganization.create({
          context: {
            ...context,
            signal: workContext.signal,
            deadlineAt: workContext.deadlineAt,
          },
          userId,
          name,
          ...(requested.terms_of_service_version === undefined
            ? {}
            : { termsOfServiceVersion: requested.terms_of_service_version }),
        }),
      decodeOrganizationReplay,
    );

    if (execution.replay) {
      reply.header('Idempotent-Replay', 'true');
    }

    const created = execution.result;
    return {
      data: {
        organization: {
          organization_id: created.organizationId,
          name: created.name,
          status: created.status,
        },
        role: created.role,
      },
      meta: { request_id: requestId },
    };
  }

  /**
   * State-idempotent by construction, so no Idempotency-Key is read: a retry
   * after success finds the name already applied and changes nothing.
   */
  @Patch(compatibleRoutePaths('organizations.rename'))
  @HttpCode(PUBLIC_ROUTES['organizations.rename'].successStatus)
  async rename(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Body() body: unknown,
  ): Promise<RenameOrganizationResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );

    const requested: RenameOrganizationRequest = parseRequestBody(
      RenameOrganizationRequestSchema,
      body,
      request,
    );
    const renamed = await this.renameOrganization.rename({
      context,
      userId,
      organizationId,
      name: requested.name,
    });

    return {
      data: {
        organization: {
          organization_id: renamed.organizationId,
          name: renamed.name,
          status: renamed.status,
        },
      },
      meta: { request_id: requestId },
    };
  }
}
