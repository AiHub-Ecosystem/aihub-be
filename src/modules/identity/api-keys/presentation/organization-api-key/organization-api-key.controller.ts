import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import type { FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  type CreateOrganizationApiKeyRequest,
  CreateOrganizationApiKeyRequestSchema,
  ListOrganizationApiKeysQuerySchema,
  type ListOrganizationApiKeysResponse,
  type OrganizationApiKeySecretResponse,
  type RevokeOrganizationApiKeyResponse,
} from '@/contracts/organization/api-key';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import { OrganizationIdPipe } from '@/modules/identity/shared/presentation/organization-id.pipe';
import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import { SandboxManagementGuard } from '@/modules/identity/shared/presentation/sandbox-management.guard';
import { bearerRequestContext } from '@/modules/identity/shared/presentation/user-identity/bearer-request-context';
import { parseOrganizationApiKeyQuery } from './organization-api-key-query';
import {
  CreateOrganizationApiKeyCommand,
  ListOrganizationApiKeysQuery,
  RevokeOrganizationApiKeyCommand,
  RotateOrganizationApiKeyCommand,
} from './organization-api-key.cqrs';
import {
  apiKeyResponse,
  mintedApiKeyResponse,
} from './organization-api-key.response';

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class OrganizationApiKeyController {
  constructor(
    private readonly commandBus: CommandBus,
    private readonly queryBus: QueryBus,
  ) {}

  // `DELETE`, following the route that disables a member: a withdrawal that
  // keeps the durable row rather than erasing it.
  @Delete(compatibleRoutePaths('organizations.apiKeys.revoke'))
  @HttpCode(PUBLIC_ROUTES['organizations.apiKeys.revoke'].successStatus)
  async revoke(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Param('apiKeyId') apiKeyId: string,
  ): Promise<RevokeOrganizationApiKeyResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );

    const key = await this.commandBus.execute(
      new RevokeOrganizationApiKeyCommand({
        context,
        userId,
        organizationId,
        apiKeyId,
      }),
    );

    return {
      data: apiKeyResponse(key),
      meta: { request_id: requestId },
    };
  }

  // A verb sub-resource, following the membership transfer route: rotation is
  // one act on one key, not a partial update of it.
  @Post(compatibleRoutePaths('organizations.apiKeys.rotate'))
  @HttpCode(PUBLIC_ROUTES['organizations.apiKeys.rotate'].successStatus)
  async rotate(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Param('apiKeyId') apiKeyId: string,
  ): Promise<OrganizationApiKeySecretResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );

    const rotated = await this.commandBus.execute(
      new RotateOrganizationApiKeyCommand({
        context,
        userId,
        organizationId,
        apiKeyId,
      }),
    );

    return {
      data: mintedApiKeyResponse(rotated),
      meta: { request_id: requestId },
    };
  }

  @Get(compatibleRoutePaths('organizations.apiKeys.list'))
  @HttpCode(PUBLIC_ROUTES['organizations.apiKeys.list'].successStatus)
  // No `Cache-Control` here, unlike creation: this response carries no
  // credential, and reserving `no-store` for the ones that do keeps it
  // meaningful.
  async list(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
  ): Promise<ListOrganizationApiKeysResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    const query = parseRequestQuery(
      ListOrganizationApiKeysQuerySchema,
      request.query,
    );
    const { after, limit } = parseOrganizationApiKeyQuery(
      query,
      organizationId,
    );

    const page = await this.queryBus.execute(
      new ListOrganizationApiKeysQuery({
        context,
        userId,
        organizationId,
        ...(after === undefined ? {} : { after }),
        limit,
      }),
    );

    return {
      data: {
        api_keys: page.keys.map(apiKeyResponse),
        next_cursor:
          page.next === undefined
            ? null
            : encodeCursor(page.next, { organizationId }),
      },
      meta: { request_id: requestId },
    };
  }

  @Post(compatibleRoutePaths('organizations.apiKeys.create'))
  @HttpCode(PUBLIC_ROUTES['organizations.apiKeys.create'].successStatus)
  // The body carries a credential that is disclosed exactly once; no cache on
  // the way to the caller may keep a copy of it.
  async create(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Body() body: unknown,
  ): Promise<OrganizationApiKeySecretResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );

    const requested: CreateOrganizationApiKeyRequest = parseRequestBody(
      CreateOrganizationApiKeyRequestSchema,
      body,
      request,
    );

    const created = await this.commandBus.execute(
      new CreateOrganizationApiKeyCommand({
        context,
        userId,
        organizationId,
        name: requested.name,
        scopes: requested.scopes,
        ...(requested.allowed_environments === undefined
          ? {}
          : { allowedEnvironments: requested.allowed_environments }),
        ...(requested.expires_at === undefined
          ? {}
          : { expiresAt: requested.expires_at }),
      }),
    );

    return {
      data: mintedApiKeyResponse(created),
      meta: { request_id: requestId },
    };
  }
}
