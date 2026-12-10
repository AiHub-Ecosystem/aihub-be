import { isRecord } from '@/common/is-record';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  PublicJsonWebKeySetSchema,
  type ReadOrganizationIdentityConfigResponse,
  type SetOrganizationIdentityConfigRequest,
  SetOrganizationIdentityConfigRequestSchema,
} from '@/contracts/organization/identity-config';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import type { StoredOrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  READ_ORGANIZATION_IDENTITY_CONFIG,
  type ReadOrganizationIdentityConfigPort,
} from '@/modules/identity/organization-identity-configuration/application/read-organization-identity-config.port';
import {
  SET_ORGANIZATION_IDENTITY_CONFIG,
  type SetOrganizationIdentityConfigPort,
} from '@/modules/identity/organization-identity-configuration/application/set-organization-identity-config.port';
import { invalidJwks } from '@/modules/identity/shared/application/jwks-errors';
import { SandboxManagementGuard } from '@/modules/identity/shared/presentation/sandbox-management.guard';

import { OrganizationIdPipe } from '@/modules/identity/shared/presentation/organization-id.pipe';
import { bearerRequestContext } from '@/modules/identity/shared/presentation/user-identity/bearer-request-context';
import {
  identityConfigEtag,
  parseIdentityConfigPrecondition,
} from './identity-config-precondition';
import { IdentityConfigSaveGuard } from './identity-config-save.guard';

type ConfiguredResponse = Extract<
  ReadOrganizationIdentityConfigResponse['data'],
  { readonly configured: true }
>;

function configuredResponse(
  config: StoredOrganizationIdentityConfig,
): ConfiguredResponse {
  return {
    configured: true,
    issuer: config.issuer,
    jwks_url: config.jwksUrl,
    public_keys_jwks:
      config.publicKeysJwks === null
        ? null
        : { keys: config.publicKeysJwks.keys.map((key) => ({ ...key })) },
    allowed_algorithms: [...config.allowedAlgorithms],
    max_assertion_ttl_seconds: config.maxAssertionTtlSeconds,
    status: config.status,
    updated_at: config.updatedAt.toISOString(),
  };
}

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class OrganizationIdentityConfigController {
  constructor(
    @Inject(READ_ORGANIZATION_IDENTITY_CONFIG)
    private readonly identityConfigs: ReadOrganizationIdentityConfigPort,
    @Inject(SET_ORGANIZATION_IDENTITY_CONFIG)
    private readonly setIdentityConfig: SetOrganizationIdentityConfigPort,
  ) {}

  @Get(compatibleRoutePaths('organizations.identityConfig.read'))
  @HttpCode(PUBLIC_ROUTES['organizations.identityConfig.read'].successStatus)
  async read(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReadOrganizationIdentityConfigResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    const result = await this.identityConfigs.read({
      context,
      userId,
      organizationId,
    });

    if (!result.configured) {
      return {
        data: { configured: false },
        meta: { request_id: requestId },
      };
    }

    const config = result.config;
    reply.header('ETag', identityConfigEtag(config.revision));
    return {
      data: configuredResponse(config),
      meta: { request_id: requestId },
    };
  }

  @Put(compatibleRoutePaths('organizations.identityConfig.set'))
  @UseGuards(IdentityConfigSaveGuard)
  @HttpCode(PUBLIC_ROUTES['organizations.identityConfig.set'].successStatus)
  async set(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReadOrganizationIdentityConfigResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    if (hasInvalidInlineJwks(body)) {
      throw invalidJwks();
    }
    const requested: SetOrganizationIdentityConfigRequest = parseRequestBody(
      SetOrganizationIdentityConfigRequestSchema,
      body,
      request,
    );
    const precondition = parseIdentityConfigPrecondition(request.headers);
    const config = await this.setIdentityConfig.set({
      context,
      userId,
      organizationId,
      issuer: requested.issuer,
      jwksUrl: requested.jwks_url ?? null,
      publicKeysJwks: requested.public_keys_jwks ?? null,
      ...(requested.allowed_algorithms === undefined
        ? {}
        : { allowedAlgorithms: requested.allowed_algorithms }),
      ...(requested.max_assertion_ttl_seconds === undefined
        ? {}
        : { maxAssertionTtlSeconds: requested.max_assertion_ttl_seconds }),
      ...(precondition === undefined ? {} : { precondition }),
    });

    reply.header('ETag', identityConfigEtag(config.revision));
    return {
      data: configuredResponse(config),
      meta: { request_id: requestId },
    };
  }
}

function hasInvalidInlineJwks(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  return (
    (value['jwks_url'] === undefined || value['jwks_url'] === null) &&
    value['public_keys_jwks'] !== undefined &&
    value['public_keys_jwks'] !== null &&
    !Value.Check(
      // arch-check: one nested field, checked to answer IDENTITY_JWKS_INVALID rather than INVALID_REQUEST
      PublicJsonWebKeySetSchema,
      value['public_keys_jwks'],
    )
  );
}
