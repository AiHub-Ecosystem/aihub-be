import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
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
import type { FastifyReply, FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  type AcceptOrganizationInvitationRequest,
  AcceptOrganizationInvitationRequestSchema,
  type AcceptOrganizationInvitationResponse,
  type CreateOrganizationInvitationRequest,
  CreateOrganizationInvitationRequestSchema,
  type CreateOrganizationInvitationResponse,
  ListOpenOrganizationInvitationsQuerySchema,
  type ListOpenOrganizationInvitationsResponse,
} from '@/contracts/organization/invitation';
import { normalizeEmail } from '@/modules/auth/public/local-auth';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import { resolveIdempotencyKey } from '@/modules/idempotency/public/idempotency-key';
import { ORGANIZATION_INVITATION_CREATE_OPERATION } from '@/modules/idempotency/public/idempotency-operation';
import {
  ACCEPT_ORGANIZATION_INVITATION,
  type AcceptOrganizationInvitationPort,
} from '@/modules/identity/invitations/application/issuing/accept-organization-invitation.port';
import type { InvitedOrganizationMember } from '@/modules/identity/invitations/application/issuing/invite-organization-member';
import {
  INVITE_ORGANIZATION_MEMBER,
  type InviteOrganizationMemberPort,
} from '@/modules/identity/invitations/application/issuing/invite-organization-member.port';
import {
  LIST_OPEN_ORGANIZATION_INVITATIONS,
  type ListOpenOrganizationInvitationsPort,
} from '@/modules/identity/invitations/application/management/list-open-organization-invitations.port';
import {
  REVOKE_ORGANIZATION_INVITATION,
  type RevokeOrganizationInvitationPort,
} from '@/modules/identity/invitations/application/management/revoke-organization-invitation.port';
import { OrganizationIdPipe } from '@/modules/identity/shared/presentation/organization-id.pipe';
import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import { SandboxManagementGuard } from '@/modules/identity/shared/presentation/sandbox-management.guard';
import { bearerRequestContext } from '@/modules/identity/shared/presentation/user-identity/bearer-request-context';
import { parseOrganizationInvitationQuery } from './organization-invitation-query';

/**
 * The durable replay snapshot. It omits the recipient email (#2217): the
 * request fingerprint binds the normalized address, so a matching replay was
 * created for the address the request names, and the response takes it from
 * there. A record written before #2217 still carries `email`; it is ignored.
 */
type InvitationReplay = Omit<InvitedOrganizationMember, 'email'>;

/**
 * ADR-0038 keeps a completed record replayable for its whole 24-hour
 * retention, so a record written before the outbox existed is still read here.
 * It carries no delivery status: that invitation was emailed synchronously and
 * will not be, so nothing is outstanding for a caller to wait on. The response
 * contract names one value for the field, and reporting it keeps the replay a
 * `201` rather than the `500` a strict reader would raise inside the retention
 * window. A stored value that is present but is not the one the response can
 * carry is still refused.
 */
function decodeInvitationReplay(value: unknown): InvitationReplay {
  if (!isRecord(value)) {
    throw internalError('stored invitation replay is invalid');
  }

  const invitationId = value['invitationId'];
  const organizationId = value['organizationId'];
  const role = value['role'];
  const expiresAt = value['expiresAt'];
  const emailDeliveryStatus = value['emailDeliveryStatus'];
  if (
    typeof invitationId !== 'string' ||
    typeof organizationId !== 'string' ||
    (role !== 'owner' && role !== 'admin' && role !== 'member') ||
    typeof expiresAt !== 'string' ||
    (emailDeliveryStatus !== undefined && emailDeliveryStatus !== 'queued')
  ) {
    throw internalError('stored invitation replay is invalid');
  }

  const parsedExpiresAt = new Date(expiresAt);
  if (Number.isNaN(parsedExpiresAt.getTime())) {
    throw internalError('stored invitation replay is invalid');
  }

  return {
    invitationId,
    organizationId,
    role,
    expiresAt: parsedExpiresAt,
    emailDeliveryStatus: emailDeliveryStatus ?? 'queued',
  };
}

@Controller()
@UseGuards(SandboxManagementGuard, UserAccessJwtGuard)
export class OrganizationInvitationController {
  constructor(
    @Inject(INVITE_ORGANIZATION_MEMBER)
    private readonly inviteMember: InviteOrganizationMemberPort,
    @Inject(IDEMPOTENCY_SERVICE)
    private readonly idempotency: IdempotencyServicePort,
    @Inject(ACCEPT_ORGANIZATION_INVITATION)
    private readonly acceptInvitation: AcceptOrganizationInvitationPort,
    @Inject(LIST_OPEN_ORGANIZATION_INVITATIONS)
    private readonly listOpenInvitations: ListOpenOrganizationInvitationsPort,
    @Inject(REVOKE_ORGANIZATION_INVITATION)
    private readonly revokeInvitation: RevokeOrganizationInvitationPort,
  ) {}

  // The router ranks this static path above the parameterised invite route, so
  // an organization that happens to be called "invitations" still resolves.
  @Post(compatibleRoutePaths('organizations.invitations.accept'))
  @HttpCode(PUBLIC_ROUTES['organizations.invitations.accept'].successStatus)
  async accept(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): Promise<AcceptOrganizationInvitationResponse> {
    const { context, requestId, userId } = bearerRequestContext(request);

    const accepted: AcceptOrganizationInvitationRequest = parseRequestBody(
      AcceptOrganizationInvitationRequestSchema,
      body,
      request,
    );

    const membership = await this.acceptInvitation.accept({
      context,
      userId,
      token: accepted.token,
    });

    return {
      data: {
        organization_id: membership.organizationId,
        role: membership.role,
        status: 'active',
      },
      meta: { request_id: requestId },
    };
  }

  @Post(compatibleRoutePaths('organizations.invitations.create'))
  @HttpCode(PUBLIC_ROUTES['organizations.invitations.create'].successStatus)
  async invite(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CreateOrganizationInvitationResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );

    const invitation: CreateOrganizationInvitationRequest = parseRequestBody(
      CreateOrganizationInvitationRequestSchema,
      body,
      request,
    );
    let email: string;
    try {
      email = normalizeEmail(invitation.email);
    } catch (error) {
      throw invalidRequest(error);
    }

    const command = {
      context,
      userId,
      organizationId,
      email,
      role: invitation.role,
    };
    await this.inviteMember.authorize(command);

    const idempotencyKey = resolveIdempotencyKey(
      ORGANIZATION_INVITATION_CREATE_OPERATION,
      request.headers['idempotency-key'],
    );
    const execution = await this.idempotency.execute(
      {
        organizationId,
        operation: ORGANIZATION_INVITATION_CREATE_OPERATION,
        scope: 'management',
        actorId: userId,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        requestBody: { email, role: invitation.role },
        requestId,
        timeoutMs: 5_000,
        responseStatus: 201,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
      },
      async (workContext): Promise<InvitationReplay> => {
        const { email: _recipient, ...snapshot } =
          await this.inviteMember.invite({
            ...command,
            context: {
              ...context,
              signal: workContext.signal,
              deadlineAt: workContext.deadlineAt,
            },
          });
        return snapshot;
      },
      decodeInvitationReplay,
    );

    if (execution.replay) {
      reply.header('Idempotent-Replay', 'true');
    }

    const created = execution.result;

    return {
      data: {
        invitation_id: created.invitationId,
        organization_id: created.organizationId,
        email,
        role: created.role,
        status: 'pending',
        expires_at: created.expiresAt.toISOString(),
        email_delivery_status: created.emailDeliveryStatus,
      },
      meta: { request_id: requestId },
    };
  }

  @Get(compatibleRoutePaths('organizations.invitations.list'))
  @HttpCode(PUBLIC_ROUTES['organizations.invitations.list'].successStatus)
  async list(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
  ): Promise<ListOpenOrganizationInvitationsResponse> {
    const { context, requestId, userId } = bearerRequestContext(
      request,
      organizationId,
    );
    const query = parseRequestQuery(
      ListOpenOrganizationInvitationsQuerySchema,
      request.query,
    );
    const { after, limit } = parseOrganizationInvitationQuery(
      query,
      organizationId,
    );
    const page = await this.listOpenInvitations.list({
      context,
      userId,
      organizationId,
      now: context.receivedAt,
      ...(after === undefined ? {} : { after }),
      limit,
    });

    return {
      data: {
        invitations: page.invitations.map((invitation) => ({
          invitation_id: invitation.invitationId,
          email: invitation.email,
          role: invitation.role,
          invited_by_username: invitation.invitedByUsername,
          created_at: invitation.createdAt.toISOString(),
          expires_at: invitation.expiresAt.toISOString(),
          status: invitation.status,
        })),
        next_cursor:
          page.next === undefined
            ? null
            : encodeCursor(page.next, { organizationId }),
      },
      meta: { request_id: requestId },
    };
  }

  @Delete(compatibleRoutePaths('organizations.invitations.revoke'))
  @HttpCode(PUBLIC_ROUTES['organizations.invitations.revoke'].successStatus)
  async revoke(
    @Req() request: FastifyRequest,
    @Param('organizationId', new OrganizationIdPipe()) organizationId: string,
    @Param('invitationId') invitationId: string,
  ): Promise<void> {
    const { context, userId } = bearerRequestContext(request, organizationId);

    await this.revokeInvitation.revoke({
      context,
      userId,
      organizationId,
      invitationId,
    });
  }
}
