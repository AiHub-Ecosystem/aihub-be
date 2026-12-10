import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { authenticatedUserContextMissing } from '@/common/errors/auth-boundary-errors';
import { getRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  type AvatarResponse,
  type AvatarUploadResponse,
  CreateAvatarUploadRequestSchema,
  type ReadAvatarResponse,
} from '@/contracts/avatar/avatar';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  AvatarUploadService,
  type PublishedAvatar,
} from '@/modules/avatar/application/upload/avatar-upload.service';
import { AVATAR_CACHE_CONTROL } from '@/modules/avatar/domain/avatar';

function authenticatedUser(request: FastifyRequest): {
  readonly userId: string;
  readonly requestId: string;
} {
  const userId = request.aihubUser?.userId;
  if (userId === undefined) {
    throw authenticatedUserContextMissing();
  }
  return { userId, requestId: String(request.id) };
}

function avatarView({ avatar, url }: PublishedAvatar): AvatarResponse['data'] {
  return {
    asset_id: avatar.assetId,
    content_type: avatar.contentType,
    byte_size: avatar.byteSize,
    accepted_at: avatar.acceptedAt.toISOString(),
    url,
  };
}

/**
 * The Avatar of the signed-in AIHUB User Account (ADR-0068). The account is
 * always the one the token names; no route takes a user id.
 */
@Controller()
@UseGuards(UserAccessJwtGuard)
export class AvatarController {
  constructor(private readonly uploads: AvatarUploadService) {}

  @Post(compatibleRoutePaths('me.avatar.uploads.create'))
  @HttpCode(PUBLIC_ROUTES['me.avatar.uploads.create'].successStatus)
  // The upload URL is a write credential for one object.
  async requestUpload(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): Promise<AvatarUploadResponse> {
    const { userId, requestId } = authenticatedUser(request);
    const uploadRequest = parseRequestBody(
      CreateAvatarUploadRequestSchema,
      body,
      request,
    );

    const upload = await this.uploads.requestUpload({
      userId,
      contentType: uploadRequest.content_type,
      byteSize: uploadRequest.byte_size,
    });

    return {
      data: {
        asset_id: upload.assetId,
        upload_url: upload.uploadUrl,
        method: 'PUT',
        headers: {
          'Content-Type': upload.contentType,
          'Content-Length': String(upload.byteSize),
          'Cache-Control': AVATAR_CACHE_CONTROL,
        },
        expires_at: upload.expiresAt.toISOString(),
      },
      meta: { request_id: requestId },
    };
  }

  @Post(compatibleRoutePaths('me.avatar.uploads.complete'))
  async completeUpload(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Param('assetId') assetId: string,
  ): Promise<AvatarResponse> {
    const { userId, requestId } = authenticatedUser(request);

    const completed = await this.uploads.completeUpload({
      userId,
      assetId,
      requestId,
      signal:
        getRequestLifecycle(request.raw)?.signal ??
        AbortSignal.timeout(
          PUBLIC_ROUTES['me.avatar.uploads.complete'].timeoutMs,
        ),
    });

    reply.status(
      completed.created
        ? PUBLIC_ROUTES['me.avatar.uploads.complete'].successStatus
        : 200,
    );
    return { data: avatarView(completed), meta: { request_id: requestId } };
  }

  @Get(compatibleRoutePaths('me.avatar.read'))
  @HttpCode(PUBLIC_ROUTES['me.avatar.read'].successStatus)
  async readAvatar(
    @Req() request: FastifyRequest,
  ): Promise<ReadAvatarResponse> {
    const { userId, requestId } = authenticatedUser(request);
    const published = await this.uploads.readAvatar(userId);
    return {
      data: { avatar: published === undefined ? null : avatarView(published) },
      meta: { request_id: requestId },
    };
  }

  @Delete(compatibleRoutePaths('me.avatar.remove'))
  @HttpCode(PUBLIC_ROUTES['me.avatar.remove'].successStatus)
  async removeAvatar(@Req() request: FastifyRequest): Promise<void> {
    const { userId, requestId } = authenticatedUser(request);
    await this.uploads.removeAvatar({
      userId,
      requestId,
      signal:
        getRequestLifecycle(request.raw)?.signal ??
        AbortSignal.timeout(PUBLIC_ROUTES['me.avatar.remove'].timeoutMs),
    });
  }
}
