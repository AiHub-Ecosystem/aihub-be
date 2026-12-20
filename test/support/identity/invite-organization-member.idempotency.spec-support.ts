import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { RequestContext } from '@/common/request-context/request-context';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type {
  AuthRateLimitScope,
  AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { ORGANIZATION_INVITATION_CREATE_OPERATION } from '@/modules/idempotency/application/idempotency-operation';
import type {
  CompleteIdempotencyInput,
  IdempotencyAttemptInput,
  IdempotencyRepositoryPort,
  IdempotencyReservation,
  ReserveIdempotencyInput,
} from '@/modules/idempotency/application/idempotency-repository.port';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import {
  InviteOrganizationMember,
  type InvitedOrganizationMember,
} from '@/modules/identity/invitations/application/issuing/invite-organization-member';
import type {
  IssuedOrganizationInviteToken,
  OrganizationInviteTokenPort,
} from '@/modules/identity/invitations/application/issuing/organization-invite-token.port';
import type {
  CreateOrganizationInvitationInput,
  OrganizationInvitationCreationRecordPort,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';

export const ORGANIZATION_ID = 'org_acme';
export const OTHER_ORGANIZATION_ID = 'org_other';
export const USER_ID = 'usr_owner';
export const OTHER_USER_ID = 'usr_other';
export const REQUEST_ID = 'req_01J00000000000000000000000';

export type StoredRecord =
  | {
      readonly state: 'pending' | 'failed';
      readonly fingerprintHex: string;
      readonly requestId: string;
    }
  | {
      readonly state: 'completed';
      readonly fingerprintHex: string;
      readonly requestId: string;
      readonly responseStatus: number;
      readonly responseBody: unknown;
    };

export class ManagementRepository implements IdempotencyRepositoryPort {
  readonly records = new Map<string, StoredRecord>();
  failReserve = false;
  failComplete = false;

  async reserve(
    input: ReserveIdempotencyInput,
  ): Promise<IdempotencyReservation> {
    if (this.failReserve) {
      throw new Error('reservation storage unavailable');
    }

    const key = this.key(input);
    const existing = this.records.get(key);
    if (existing === undefined) {
      this.records.set(key, {
        state: 'pending',
        fingerprintHex: input.fingerprintHex,
        requestId: input.requestId,
      });
      return { kind: 'claimed', requestId: input.requestId };
    }

    if (existing.fingerprintHex !== input.fingerprintHex) {
      return { kind: 'conflict', reason: 'fingerprint' };
    }
    if (existing.state === 'pending') {
      return { kind: 'conflict', reason: 'pending' };
    }
    if (existing.state === 'failed') {
      this.records.set(key, {
        state: 'pending',
        fingerprintHex: input.fingerprintHex,
        requestId: input.requestId,
      });
      return { kind: 'claimed', requestId: input.requestId };
    }
    if (existing.state !== 'completed') {
      throw new Error('claim state is invalid');
    }
    return {
      kind: 'replay',
      responseStatus: existing.responseStatus,
      responseBody: existing.responseBody,
    };
  }

  async complete(input: CompleteIdempotencyInput): Promise<void> {
    if (this.failComplete) {
      throw new Error('completion storage unavailable');
    }
    const key = this.key(input);
    const existing = this.records.get(key);
    if (
      existing?.state !== 'pending' ||
      existing.requestId !== input.requestId
    ) {
      throw new Error('claim is not pending');
    }
    this.records.set(key, {
      state: 'completed',
      fingerprintHex: existing.fingerprintHex,
      requestId: input.requestId,
      responseStatus: input.responseStatus,
      responseBody: input.responseBody,
    });
  }

  async markFailed(input: IdempotencyAttemptInput): Promise<void> {
    const key = this.key(input);
    const existing = this.records.get(key);
    if (
      existing?.state !== 'pending' ||
      existing.requestId !== input.requestId
    ) {
      throw new Error('claim is not pending');
    }
    this.records.set(key, {
      state: 'failed',
      fingerprintHex: existing.fingerprintHex,
      requestId: input.requestId,
    });
  }

  async delete(input: IdempotencyAttemptInput): Promise<void> {
    this.records.delete(this.key(input));
  }

  async cleanupExpired(_cutoff?: Date, _batchSize?: number): Promise<number> {
    return 0;
  }

  private key(input: {
    readonly organizationId: string | null;
    readonly operation: string;
    readonly actorScope?: string;
    readonly idempotencyKey: string;
  }): string {
    return [
      input.organizationId,
      input.operation,
      input.actorScope ?? '',
      input.idempotencyKey,
    ].join(':');
  }
}

export function decodeInvitation(value: unknown): InvitedOrganizationMember {
  if (!isRecord(value)) {
    throw new Error('invalid stored invitation');
  }
  const { invitationId, organizationId, email, role, expiresAt } = value;
  if (
    typeof invitationId !== 'string' ||
    typeof organizationId !== 'string' ||
    typeof email !== 'string' ||
    (role !== 'owner' && role !== 'admin' && role !== 'member') ||
    value['emailDeliveryStatus'] !== 'queued'
  ) {
    throw new Error('invalid stored invitation');
  }
  const parsedExpiresAt =
    expiresAt instanceof Date
      ? expiresAt
      : typeof expiresAt === 'string'
        ? new Date(expiresAt)
        : undefined;
  if (
    parsedExpiresAt === undefined ||
    Number.isNaN(parsedExpiresAt.getTime())
  ) {
    throw new Error('invalid stored invitation');
  }
  return {
    invitationId,
    organizationId,
    email,
    role,
    expiresAt: parsedExpiresAt,
    emailDeliveryStatus: value['emailDeliveryStatus'],
  };
}

export function context(
  organizationId: string,
  requestId: string,
): RequestContext {
  const receivedAt = new Date();
  return {
    requestId,
    receivedAt,
    deadlineAt: new Date(receivedAt.getTime() + 5_000),
    operationTimeoutMs: 5_000,
    organizationId,
    scopes: [],
    signal: new AbortController().signal,
  };
}

export class RateLimiterFake implements AuthRateLimiterPort {
  readonly counts = new Map<string, number>();
  rejectScope: AuthRateLimitScope | undefined;

  async check(): Promise<{ readonly allowed: true }> {
    return { allowed: true };
  }

  async consume(
    input: Parameters<AuthRateLimiterPort['consume']>[0],
  ): Promise<{ readonly allowed: boolean; readonly retryAfterMs?: number }> {
    const counterKey = `${input.scope}:${input.key}`;
    const count = (this.counts.get(counterKey) ?? 0) + 1;
    this.counts.set(counterKey, count);
    return input.scope === this.rejectScope || count > input.limit
      ? { allowed: false, retryAfterMs: 12_345 }
      : { allowed: true };
  }
}

export async function refuseBacklogged(): Promise<void> {
  throw new AppError({
    code: 'EMAIL_DELIVERY_BACKLOGGED',
    message: 'Email delivery is delayed; try again later',
    retryable: true,
    retryAfterMs: 60_000,
  });
}

export function storeUnavailable(): AppError {
  return new AppError({
    code: 'INTERNAL_ERROR',
    message: 'Identity store is unavailable',
    retryable: false,
  });
}

export class InviteIdempotencyHarness {
  repository!: ManagementRepository;
  service!: IdempotencyService;
  inviteMember!: InviteOrganizationMember;
  membership!: Pick<OrganizationMembershipPort, 'resolveMembership'>;
  invitations!: OrganizationInvitationCreationRecordPort;
  invitationCreateInputs!: CreateOrganizationInvitationInput[];
  invitationCreateErrors!: Error[];
  tokenIssuer!: OrganizationInviteTokenPort;
  rateLimiter!: RateLimiterFake;
  issuedTokenCount!: number;
  admitEmail!: () => Promise<void>;
  emailOutbox!: EmailOutboxPort;

  reset(): void {
    this.admitEmail = async () => undefined;
    this.emailOutbox = {
      withAdmission: async (_kind, operation) => {
        await this.admitEmail();
        return operation();
      },
      reserveAuthenticationEmailRecipient: async () => true,
      queue: async () => 'edr_queued',
      withdraw: async () => undefined,
    };
    this.repository = new ManagementRepository();
    this.service = new IdempotencyService(this.repository);
    this.rateLimiter = new RateLimiterFake();
    this.issuedTokenCount = 0;
    this.invitationCreateInputs = [];
    this.invitationCreateErrors = [];
    this.membership = {
      resolveMembership: async ({ organizationId, userId }) => ({
        kind: 'active',
        membership: {
          organizationId,
          userId,
          organizationStatus: 'active',
          role: 'owner',
          status: 'active',
        },
      }),
    };
    this.invitations = {
      createInvitation: async (input) => {
        this.invitationCreateInputs.push(input);
        const error = this.invitationCreateErrors.shift();
        if (error) throw error;
        return { kind: 'created' } as const;
      },
    };
    this.tokenIssuer = {
      issue: (now: Date): IssuedOrganizationInviteToken => {
        this.issuedTokenCount += 1;
        return {
          id: `oiv_${this.issuedTokenCount}`,
          raw: `raw-token-${this.issuedTokenCount}`,
          hash: `hash-${this.issuedTokenCount}`,
          expiresAt: new Date(now.getTime() + 86_400_000),
        };
      },
      hash: (raw: string) => raw,
    };
    this.inviteMember = new InviteOrganizationMember(
      this.membership,
      this.invitations,
      this.tokenIssuer,
      this.rateLimiter,
      this.emailOutbox,
    );
  }

  execute(input: {
    readonly organizationId?: string;
    readonly userId?: string;
    readonly requestId?: string;
    readonly idempotencyKey?: string;
    readonly email?: string;
    readonly role?: 'owner' | 'admin' | 'member';
  }) {
    const organizationId = input.organizationId ?? ORGANIZATION_ID;
    const userId = input.userId ?? USER_ID;
    const requestId = input.requestId ?? REQUEST_ID;
    const email = input.email ?? 'invitee@example.com';
    const normalizedEmail = email.trim().toLowerCase();
    const role = input.role ?? 'member';
    const requestContext = context(organizationId, requestId);
    const command = {
      context: requestContext,
      userId,
      organizationId,
      email,
      role,
    };
    const idempotencyInput = {
      organizationId,
      operation: ORGANIZATION_INVITATION_CREATE_OPERATION,
      scope: 'management' as const,
      actorId: userId,
      requestBody: { email: normalizedEmail, role },
      requestId,
      timeoutMs: 5_000,
      responseStatus: 201,
      signal: requestContext.signal,
      deadlineAt: requestContext.deadlineAt,
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
    };
    return this.service.execute(
      idempotencyInput,
      (workContext) =>
        this.inviteMember.invite({
          ...command,
          context: {
            ...requestContext,
            signal: workContext.signal,
            deadlineAt: workContext.deadlineAt,
          },
        }),
      decodeInvitation,
    );
  }
}
