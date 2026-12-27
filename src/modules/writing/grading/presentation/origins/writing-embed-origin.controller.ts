import {
  Body,
  Controller,
  Delete,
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
import { AppError, internalError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  AddWritingEmbedOriginRequestSchema,
  type ListWritingEmbedOriginsResponse,
  type WritingEmbedOriginConfiguration,
  WritingEmbedOriginQuerySchema,
  type WritingEmbedOriginResponse,
} from '@/contracts/organization/writing-embed-origin';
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
  WRITING_EMBED_CONFIG_REPOSITORY,
  WRITING_EMBED_ORIGIN_LIMIT,
  type WritingEmbedConfigRepositoryPort,
  type WritingEmbedEnvironment,
  isValidWritingEmbedOrigin,
} from '@/modules/writing/grading/application/writing-embed-config.port';

function responseConfiguration(
  environment: WritingEmbedEnvironment,
  config:
    | {
        readonly embedId: string;
        readonly origins: readonly string[];
      }
    | undefined,
): WritingEmbedOriginConfiguration {
  return {
    environment,
    embed_id: config?.embedId ?? null,
    origins: [...(config?.origins ?? [])],
  };
}

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class WritingEmbedOriginController {
  constructor(
    @Inject(WRITING_EMBED_CONFIG_REPOSITORY)
    private readonly configs: WritingEmbedConfigRepositoryPort,
    @Inject(ORGANIZATION_MEMBERSHIP)
    private readonly membership: OrganizationMembershipPort,
  ) {}

  @Get(compatibleRoutePaths('organizations.writingEmbedOrigins.list'))
  @HttpCode(
    PUBLIC_ROUTES['organizations.writingEmbedOrigins.list'].successStatus,
  )
  async list(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
  ): Promise<ListWritingEmbedOriginsResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    await requireOrganizationManager(
      this.membership,
      { context, userId, organizationId },
      'Organization manager access is required',
    );
    const [production, sandbox] = await Promise.all([
      this.configs.findConfig(organizationId, 'production'),
      this.configs.findConfig(organizationId, 'sandbox'),
    ]);
    return {
      data: {
        origin_limit: WRITING_EMBED_ORIGIN_LIMIT,
        configurations: [
          responseConfiguration('production', production),
          responseConfiguration('sandbox', sandbox),
        ],
      },
      meta: { request_id: requestId },
    };
  }

  @Post(compatibleRoutePaths('organizations.writingEmbedOrigins.add'))
  @HttpCode(
    PUBLIC_ROUTES['organizations.writingEmbedOrigins.add'].successStatus,
  )
  async add(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Body() body: unknown,
  ): Promise<WritingEmbedOriginResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    const input = parseRequestBody(
      AddWritingEmbedOriginRequestSchema,
      body,
      request,
    );
    if (!isValidWritingEmbedOrigin(input.origin, input.environment)) {
      throw invalidRequest();
    }
    const result = await this.configs.addOrigin({
      organizationId,
      environment: input.environment,
      origin: input.origin,
      actorUserId: userId,
      requestId,
      occurredAt: context.receivedAt,
    });
    if (
      result.kind === 'caller_not_authorized' ||
      result.kind === 'organization_not_found'
    ) {
      throw forbidden('Organization manager access is required');
    }
    if (result.kind === 'limit_exceeded') {
      throw new AppError({
        code: 'ORGANIZATION_CREATION_LIMIT_REACHED',
        message: 'The organization writing embed origin limit has been reached',
        retryable: false,
      });
    }
    if (result.kind === 'actor_invalid') {
      throw internalError('writing embed origin actor is unavailable');
    }
    return {
      data: responseConfiguration(input.environment, result.config),
      meta: { request_id: requestId },
    };
  }

  @Delete(compatibleRoutePaths('organizations.writingEmbedOrigins.remove'))
  @HttpCode(
    PUBLIC_ROUTES['organizations.writingEmbedOrigins.remove'].successStatus,
  )
  async remove(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
  ): Promise<WritingEmbedOriginResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    const query = parseRequestQuery(
      WritingEmbedOriginQuerySchema,
      request.query,
    );
    const result = await this.configs.removeOrigin({
      organizationId,
      environment: query.environment,
      origin: query.origin,
      actorUserId: userId,
      requestId,
      occurredAt: context.receivedAt,
    });
    if (
      result.kind === 'caller_not_authorized' ||
      result.kind === 'organization_not_found'
    ) {
      throw forbidden('Organization manager access is required');
    }
    if (result.kind === 'actor_invalid') {
      throw internalError('writing embed origin actor is unavailable');
    }
    const config =
      result.kind === 'config_not_found' ? undefined : result.config;
    return {
      data: responseConfiguration(query.environment, config),
      meta: { request_id: requestId },
    };
  }
}
