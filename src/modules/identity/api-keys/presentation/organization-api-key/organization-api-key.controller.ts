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
  Res,
  UseGuards,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { internalError } from '@/common/errors/app-error';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import { isRecord } from '@/common/is-record';
import {
  type CreateOrganizationApiKeyRequest,
  CreateOrganizationApiKeyRequestSchema,
  ListOrganizationApiKeysQuerySchema,
  type ListOrganizationApiKeysResponse,
  type OrganizationApiKeySecretResponse,
  type RevokeOrganizationApiKeyResponse,
} from '@/contracts/organization/api-key';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import { resolveIdempotencyKey } from '@/modules/idempotency/public/idempotency-key';
import {
  ORGANIZATION_API_KEY_CREATE_OPERATION,
  ORGANIZATION_API_KEY_ROTATE_OPERATION,
} from '@/modules/idempotency/public/idempotency-operation';
import { OrganizationIdPipe } from '@/modules/identity/shared/presentation/organization-id.pipe';
import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import { SandboxManagementGuard } from '@/modules/identity/shared/presentation/sandbox-management.guard';
import { bearerRequestContext } from '@/modules/identity/shared/presentation/user-identity/bearer-request-context';
import { parseOrganizationApiKeyQuery } from './organization-api-key-query';
import {
  AuthorizeCreateOrganizationApiKeyCommand,
  AuthorizeRotateOrganizationApiKeyCommand,
  CreateOrganizationApiKeyCommand,
  ListOrganizationApiKeysQuery,
  RevokeOrganizationApiKeyCommand,
  RotateOrganizationApiKeyCommand,
} from './organization-api-key.cqrs';
import {
  apiKeyResponse,
  mintedApiKeyResponse,
} from './organization-api-key.response';

/**
 * The durable replay snapshot of a minted key (#303, ADR-0038 as amended).
 * It deliberately omits `apiKey`: the raw credential is disclosed on the
 * first response only and never stored readable, so a replay returns this
 * metadata with `api_key: null`. The snapshot describes the key as minted;
 * current state stays readable from the live inventory and rotation.
 */
interface MintedApiKeySnapshot {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
  readonly createdByUsername: string | null;
  readonly lastRotatedByUsername: string | null;
}

type MintedApiKey = MintedApiKeySnapshot & { readonly apiKey: string };

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

function decodeMintedApiKeyReplay(value: unknown): MintedApiKeySnapshot {
  if (!isRecord(value)) {
    throw internalError('stored api key replay is invalid');
  }
  const {
    id,
    organizationId,
    name,
    keyPrefix,
    scopes,
    allowedEnvironments,
    expiresAt,
    createdAt,
    createdByUsername,
    lastRotatedByUsername,
  } = value;
  if (
    typeof id !== 'string' ||
    typeof organizationId !== 'string' ||
    typeof name !== 'string' ||
    typeof keyPrefix !== 'string' ||
    !isStringList(scopes) ||
    !isStringList(allowedEnvironments) ||
    !isNullableString(expiresAt) ||
    typeof createdAt !== 'string' ||
    !isNullableString(createdByUsername) ||
    !isNullableString(lastRotatedByUsername)
  ) {
    throw internalError('stored api key replay is invalid');
  }
  const parsedExpiresAt = expiresAt === null ? null : new Date(expiresAt);
  const parsedCreatedAt = new Date(createdAt);
  if (
    (parsedExpiresAt !== null && Number.isNaN(parsedExpiresAt.getTime())) ||
    Number.isNaN(parsedCreatedAt.getTime())
  ) {
    throw internalError('stored api key replay is invalid');
  }
  return {
    id,
    organizationId,
    name,
    keyPrefix,
    scopes,
    allowedEnvironments,
    expiresAt: parsedExpiresAt,
    createdAt: parsedCreatedAt,
    createdByUsername,
    lastRotatedByUsername,
  };
}

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class OrganizationApiKeyController {
  constructor(
    private readonly commandBus: CommandBus,
    private readonly queryBus: QueryBus,
    @Inject(IDEMPOTENCY_SERVICE)
    private readonly idempotency: IdempotencyServicePort,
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
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<OrganizationApiKeySecretResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );

    const input = { context, userId, organizationId, apiKeyId };
    // Current admission settles before the idempotency seam, so a replay
    // cannot disclose the stored snapshot to a caller admission now refuses.
    await this.commandBus.execute(
      new AuthorizeRotateOrganizationApiKeyCommand(input),
    );

    const idempotencyKey = resolveIdempotencyKey(
      ORGANIZATION_API_KEY_ROTATE_OPERATION,
      request.headers['idempotency-key'],
    );
    let minted: MintedApiKey | undefined;
    const execution = await this.idempotency.execute(
      {
        organizationId,
        operation: ORGANIZATION_API_KEY_ROTATE_OPERATION,
        scope: 'management',
        actorId: userId,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        requestBody: { apiKeyId },
        requestId,
        timeoutMs: 5_000,
        responseStatus:
          PUBLIC_ROUTES['organizations.apiKeys.rotate'].successStatus,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
      },
      async (workContext): Promise<MintedApiKeySnapshot> => {
        const rotated = await this.commandBus.execute(
          new RotateOrganizationApiKeyCommand({
            ...input,
            context: {
              ...context,
              signal: workContext.signal,
              deadlineAt: workContext.deadlineAt,
            },
          }),
        );
        minted = rotated;
        const { apiKey: _rawCredential, ...snapshot } = rotated;
        return snapshot;
      },
      decodeMintedApiKeyReplay,
    );

    if (execution.replay) {
      reply.header('Idempotent-Replay', 'true');
    }
    if (!execution.replay && minted === undefined) {
      throw internalError('rotated api key result is unavailable');
    }

    return {
      data: mintedApiKeyResponse(
        minted ?? { ...execution.result, apiKey: null },
      ),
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
    @Res({ passthrough: true }) reply: FastifyReply,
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

    const input = {
      context,
      userId,
      organizationId,
      name: requested.name,
      scopes: requested.scopes,
      allowedEnvironments: requested.allowed_environments,
      ...(requested.expires_at === undefined
        ? {}
        : { expiresAt: requested.expires_at }),
    };
    // Current admission settles before the idempotency seam, so a replay
    // cannot disclose the stored snapshot to a caller admission now refuses.
    await this.commandBus.execute(
      new AuthorizeCreateOrganizationApiKeyCommand(input),
    );

    const idempotencyKey = resolveIdempotencyKey(
      ORGANIZATION_API_KEY_CREATE_OPERATION,
      request.headers['idempotency-key'],
    );
    let minted: MintedApiKey | undefined;
    const execution = await this.idempotency.execute(
      {
        organizationId,
        operation: ORGANIZATION_API_KEY_CREATE_OPERATION,
        scope: 'management',
        actorId: userId,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        requestBody: {
          name: requested.name,
          scopes: requested.scopes,
          allowed_environments: requested.allowed_environments,
          ...(requested.expires_at === undefined
            ? {}
            : { expires_at: requested.expires_at }),
        },
        requestId,
        timeoutMs: 5_000,
        responseStatus:
          PUBLIC_ROUTES['organizations.apiKeys.create'].successStatus,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
      },
      async (workContext): Promise<MintedApiKeySnapshot> => {
        const created = await this.commandBus.execute(
          new CreateOrganizationApiKeyCommand({
            ...input,
            context: {
              ...context,
              signal: workContext.signal,
              deadlineAt: workContext.deadlineAt,
            },
          }),
        );
        minted = created;
        const { apiKey: _rawCredential, ...snapshot } = created;
        return snapshot;
      },
      decodeMintedApiKeyReplay,
    );

    if (execution.replay) {
      reply.header('Idempotent-Replay', 'true');
    }
    if (!execution.replay && minted === undefined) {
      throw internalError('created api key result is unavailable');
    }

    return {
      data: mintedApiKeyResponse(
        minted ?? { ...execution.result, apiKey: null },
      ),
      meta: { request_id: requestId },
    };
  }
}
