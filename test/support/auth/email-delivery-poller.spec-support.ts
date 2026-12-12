import type { EmailDeliveryPayload } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import type { EmailNoticeResolvers } from '@/modules/auth/email-delivery/application/payload/email-delivery-payload';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type {
  EmailCredentialActionabilityPort,
  EmailCredentialState,
} from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import {
  type ClaimEmailDeliveryRequestsInput,
  type ClaimedFailureReport,
  type EmailDeliveryDispatchState,
  type EmailDeliveryErrorCode,
  type EmailDeliveryKind,
  type EmailDeliveryRequestRecord,
  type ReleaseUnspentEmailAttemptInput,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type {
  EmailAttemptReservation,
  EmailDispatchPollerPort,
} from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import {
  type EmailPayloadCipherPort,
  EmailPayloadUnknownKeyVersionError,
} from '@/modules/auth/email-delivery/application/ports/email-payload-cipher.port';
import type {
  EmailProviderOutageCircuitPort,
  EmailProviderSendPermit,
} from '@/modules/auth/email-delivery/application/ports/email-provider-outage-circuit.port';
import type { EmailDailySendBudgetPort } from '@/modules/auth/email-delivery/application/ports/email-send-daily-budget.port';
import type {
  EmailSendRateLimiterPort,
  EmailSendRateReservation,
} from '@/modules/auth/email-delivery/application/ports/email-send-rate-limiter.port';
import type {
  EmailDispatchOptions,
  EmailMessage,
  EmailProviderResponse,
  EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';

export const NOW = new Date('2026-10-05T12:00:00.000Z');
export const HOUR = 60 * 60 * 1000;
export const TOKEN = 'raw-opaque-token';
export const TOKEN_HASH = 'a'.repeat(64);
export const ROW_ID = 'edr_01J00000000000000000000000';
export const VERIFICATION_PAYLOAD = {
  email: 'person@example.com',
  token: TOKEN,
  expiresAt: new Date(NOW.getTime() + HOUR).toISOString(),
};
export const INVITATION_PAYLOAD = {
  ...VERIFICATION_PAYLOAD,
  organizationName: 'Example Organization',
  role: 'member' as const,
};

export class FakeInvitationEmailRateLimiter implements AuthRateLimiterPort {
  calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
  result: Awaited<ReturnType<AuthRateLimiterPort['consume']>> = {
    allowed: true,
  };

  async check(): Promise<Awaited<ReturnType<AuthRateLimiterPort['check']>>> {
    return { allowed: true };
  }

  async consume(input: Parameters<AuthRateLimiterPort['consume']>[0]) {
    this.calls.push(input);
    return this.result;
  }
}

export class FakeStore implements EmailDispatchPollerPort {
  claims: ClaimEmailDeliveryRequestsInput[] = [];
  claimResult: EmailDeliveryRequestRecord[] = [];
  accepted: string[] = [];
  acceptedProviderMessageIds: (string | undefined)[] = [];
  providerMessageIds = new Map<string, string>();
  failMarkProviderAccepted = 0;
  cancelled: { id: string; reason: string }[] = [];
  failed: { id: string; errorCode: string }[] = [];
  attempts: { id: string; errorCode: string }[] = [];
  reserved: string[] = [];
  unspent: Pick<
    ReleaseUnspentEmailAttemptInput,
    'id' | 'previousAttempts' | 'previousAttemptAt' | 'retryAt'
  >[] = [];
  deferred: string[] = [];
  unreported: EmailDeliveryRequestRecord[] = [];
  exhausted: EmailDeliveryRequestRecord[] = [];
  reconcileLimits: number[] = [];
  reported: string[] = [];
  claimed: string[] = [];
  released: string[] = [];

  async claim(
    input: ClaimEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    this.claims.push(input);
    return this.claimResult.filter((request) => {
      if (input.ids !== undefined && !input.ids.includes(request.id)) {
        return false;
      }
      const deferredAt = this.deferred.lastIndexOf(request.id);
      const retryAt =
        deferredAt < 0 ? undefined : this.deferredUntil[deferredAt];
      return retryAt === undefined || retryAt.getTime() <= input.now.getTime();
    });
  }

  /** What the store reports for a row; null reads as a row that is gone. */
  dispatchState: EmailDeliveryDispatchState | null = null;

  async readDispatchState() {
    return this.dispatchState;
  }

  readonly firstHandoffs = new Set<string>();

  async recordFirstProviderHandoff(input: {
    id: string;
    owner: string;
    handedOffAt: Date;
    providerMessageId: string | undefined;
  }): Promise<boolean> {
    if (this.firstHandoffs.has(input.id)) {
      // A later accepted retry still stages its provider ID durably, without
      // replacing a different ID that is already staged (#2339).
      if (
        input.providerMessageId !== undefined &&
        !this.providerMessageIds.has(input.id)
      ) {
        this.providerMessageIds.set(input.id, input.providerMessageId);
      }
      return false;
    }
    this.firstHandoffs.add(input.id);
    if (input.providerMessageId !== undefined) {
      this.providerMessageIds.set(input.id, input.providerMessageId);
    }
    return true;
  }

  async markProviderAccepted(input: {
    id: string;
    providerMessageId?: string;
  }): Promise<void> {
    if (this.failMarkProviderAccepted > 0) {
      this.failMarkProviderAccepted -= 1;
      throw new Error('the outbox store is unavailable');
    }
    this.accepted.push(input.id);
    this.acceptedProviderMessageIds.push(input.providerMessageId);
  }

  async markCancelled(input: {
    id: string;
    reason: string;
  }): Promise<void> {
    this.cancelled.push({ id: input.id, reason: input.reason });
  }

  /** How many terminal writes are rejected before one lands. */
  failMarkFailed = 0;

  async markFailed(input: {
    id: string;
    errorCode: EmailDeliveryErrorCode;
    failedAt: Date;
  }): Promise<void> {
    if (this.failMarkFailed > 0) {
      this.failMarkFailed -= 1;
      throw new Error('the outbox store is unavailable');
    }
    this.failed.push({ id: input.id, errorCode: input.errorCode });
    const row = this.claimResult.find((claimed) => claimed.id === input.id);
    if (row !== undefined) {
      this.unreported.push({
        ...row,
        status: 'failed',
        payloadCiphertext: null,
        lastErrorCode: input.errorCode,
        completedAt: input.failedAt,
      });
    }
  }

  /** When each failed attempt was recorded; the claim's backoff starts there. */
  failedAttemptTimes: Date[] = [];

  async recordFailedAttempt(input: {
    id: string;
    errorCode: string;
    attemptedAt: Date;
  }): Promise<void> {
    this.attempts.push({ id: input.id, errorCode: input.errorCode });
    this.failedAttemptTimes.push(input.attemptedAt);
  }

  async reserveAttempt(input: {
    id: string;
    leaseExpiresAt: Date;
  }): Promise<EmailAttemptReservation> {
    this.reserved.push(input.id);
    return { leaseExpiresAt: input.leaseExpiresAt };
  }

  unavailableListing = false;

  async hasUnavailableUndeliverableListing(): Promise<boolean> {
    return this.unavailableListing;
  }

  async releaseUnspentAttempt(
    input: ReleaseUnspentEmailAttemptInput,
  ): Promise<void> {
    this.unspent.push({
      id: input.id,
      previousAttempts: input.previousAttempts,
      previousAttemptAt: input.previousAttemptAt,
      retryAt: input.retryAt,
    });
    this.deferred.push(input.id);
    this.deferredUntil.push(input.retryAt);
  }

  deferredUntil: Date[] = [];
  stale: EmailDeliveryRequestRecord[] = [];
  staleCutoffs: {
    createdAtOrBefore: Date;
    kinds: readonly EmailDeliveryKind[];
  }[] = [];

  async releaseDeferred(input: { id: string; retryAt: Date }): Promise<void> {
    this.deferred.push(input.id);
    this.deferredUntil.push(input.retryAt);
  }

  async settleStale(input: {
    createdAtOrBefore: Date;
    kinds: readonly EmailDeliveryKind[];
  }): Promise<readonly EmailDeliveryRequestRecord[]> {
    this.staleCutoffs.push({
      createdAtOrBefore: input.createdAtOrBefore,
      kinds: input.kinds,
    });
    return this.stale.filter((row) => input.kinds.includes(row.kind));
  }

  async failExhausted(): Promise<readonly EmailDeliveryRequestRecord[]> {
    this.unreported.push(...this.exhausted);
    return this.exhausted;
  }

  /** Each claim's identity, in the order handed out. */
  claimsHandedOut: Date[] = [];
  reportedClaims: Date[] = [];
  releasedClaims: Date[] = [];
  /** How many acknowledgements fail before one succeeds. */
  failMarkReported = 0;
  private claimSequence = 0;

  async claimUnreportedFailures(input: {
    limit: number;
  }): Promise<readonly ClaimedFailureReport[]> {
    this.reconcileLimits.push(input.limit);
    const claimed = this.unreported.slice(0, input.limit).map((row) => {
      this.claimSequence += 1;
      return {
        ...row,
        claim: new Date(Date.UTC(2030, 0, 1) + this.claimSequence),
      };
    });
    this.claimed.push(...claimed.map((row) => row.id));
    this.claimsHandedOut.push(...claimed.map((row) => row.claim));
    return claimed;
  }

  async markFailureReported(input: { id: string; claim: Date }): Promise<void> {
    if (this.failMarkReported > 0) {
      this.failMarkReported -= 1;
      throw new Error('the outbox store is unavailable');
    }
    this.reported.push(input.id);
    this.reportedClaims.push(input.claim);
  }

  async releaseFailureNotification(input: {
    id: string;
    claim: Date;
  }): Promise<void> {
    this.released.push(input.id);
    this.releasedClaims.push(input.claim);
  }
}

export class FakeCredentials implements EmailCredentialActionabilityPort {
  state: EmailCredentialState = 'actionable';
  checked: { kind: EmailDeliveryKind; tokenHash: string }[] = [];

  async check(input: {
    kind: EmailDeliveryKind;
    tokenHash: string;
    now: Date;
  }): Promise<EmailCredentialState> {
    this.checked.push({ kind: input.kind, tokenHash: input.tokenHash });
    return this.state;
  }
}

export interface RecordedSend {
  readonly message: EmailMessage;
  readonly idempotencyKey: string | undefined;
}

export class RecordingSender implements EmailSenderPort {
  sends: RecordedSend[] = [];
  failure: Error | undefined;
  response: EmailProviderResponse = {
    status: 202,
    retryAfter: undefined,
  };

  async send(
    message: EmailMessage,
    options?: EmailDispatchOptions,
  ): Promise<EmailProviderResponse> {
    this.sends.push({ message, idempotencyKey: options?.idempotencyKey });
    if (this.failure !== undefined) throw this.failure;
    return this.response;
  }
}

export class FakeEmailSendRateLimiter implements EmailSendRateLimiterPort {
  reservations = 0;
  result: EmailSendRateReservation = { reserved: true };
  failure: Error | undefined;

  async reserve(): Promise<EmailSendRateReservation> {
    this.reservations += 1;
    if (this.failure !== undefined) throw this.failure;
    return this.result;
  }
}

export class FakeEmailProviderOutageCircuit
  implements EmailProviderOutageCircuitPort
{
  permit: EmailProviderSendPermit = { allowed: true };
  readonly failures: number[] = [];
  readonly failedProbeTokens: (string | undefined)[] = [];
  readonly releases: string[] = [];
  reachable = 0;
  /** What each success told the circuit about the send that succeeded. */
  readonly reachableSent: (
    | {
        readonly generation?: number;
        readonly probeToken?: string;
      }
    | undefined
  )[] = [];
  /** Runs before a failure is recorded, to let the clock move during the write. */
  beforeFailure: (() => void) | undefined;
  outageDurationMs = 0;
  cooldownMs = 5_000;
  recordFailureError: Error | undefined;
  recordReachableError: Error | undefined;

  async acquireSendPermit(): Promise<EmailProviderSendPermit> {
    return this.permit;
  }

  async releaseProbe(probeToken: string): Promise<void> {
    this.releases.push(probeToken);
  }

  async recordProviderFailure(
    retryAfterMs: number,
    probeToken?: string,
  ): Promise<number> {
    this.beforeFailure?.();
    if (this.recordFailureError !== undefined) throw this.recordFailureError;
    this.failures.push(retryAfterMs);
    this.failedProbeTokens.push(probeToken);
    return Math.max(this.cooldownMs, retryAfterMs);
  }

  async recordProviderReachable(sent?: {
    readonly generation?: number;
    readonly probeToken?: string;
  }): Promise<void> {
    if (this.recordReachableError !== undefined) {
      throw this.recordReachableError;
    }
    this.reachable += 1;
    this.reachableSent.push(sent);
  }

  async readOutageDurationMs(): Promise<number> {
    return this.outageDurationMs;
  }
}

export function claimed(
  overrides: Partial<EmailDeliveryRequestRecord> = {},
): EmailDeliveryRequestRecord {
  return {
    id: ROW_ID,
    kind: 'verification_email',
    status: 'queued',
    payloadCiphertext: 'sealed',
    attempts: 0,
    lastAttemptAt: null,
    lastErrorCode: null,
    cancelReason: null,
    createdAt: NOW,
    completedAt: null,
    providerMessageId: null,
    ...overrides,
  };
}

export function sealed(payload: EmailDeliveryPayload): EmailPayloadCipherPort {
  return {
    encrypt: (): string => 'sealed',
    decrypt: (): string => JSON.stringify(payload),
  };
}

export function unreadableCipher(): EmailPayloadCipherPort {
  return {
    encrypt: (): string => 'sealed',
    decrypt: () => {
      throw new Error('email outbox envelope is malformed');
    },
  };
}

export function unknownKeyVersionCipher(): EmailPayloadCipherPort {
  return {
    encrypt: (): string => 'sealed',
    decrypt: () => {
      throw new EmailPayloadUnknownKeyVersionError();
    },
  };
}

export function harness(
  options: {
    batchSize?: number;
    payload?: EmailDeliveryPayload;
    sender?: RecordingSender;
    credential?: EmailCredentialState;
    rateReservation?: {
      readonly reserved: boolean;
      readonly retryAfterMs?: number;
    };
    rateLimiter?: FakeEmailSendRateLimiter;
    outageCircuit?: FakeEmailProviderOutageCircuit;
    dailySendBudget?: Pick<EmailDailySendBudgetPort, 'reserve'>;
    invitationEmailRateLimiter?: AuthRateLimiterPort;
    now?: () => Date;
    notices?: EmailNoticeResolvers;
    onTerminalFailure?: (failure: {
      readonly id: string;
      readonly kind: EmailDeliveryKind;
      readonly errorCode: string;
    }) => void;
    onProviderConfigurationFailure?: (failure: {
      readonly status: number;
    }) => void;
    onFirstProviderHandoff?: (handoff: {
      readonly kind: EmailDeliveryKind;
      readonly latencyMs: number;
    }) => void;
    onProviderMessageIdParseError?: (
      kind: EmailDeliveryKind,
      reason: 'missing' | 'malformed',
    ) => void;
    onUndeliverableKeyHeld?: () => void;
  } = {},
): {
  poller: EmailDeliveryPoller;
  store: FakeStore;
  credentials: FakeCredentials;
  sender: RecordingSender;
  outageCircuit: FakeEmailProviderOutageCircuit;
  invitationEmailRateLimiter: AuthRateLimiterPort;
  rateLimiter: FakeEmailSendRateLimiter;
} {
  const store = new FakeStore();
  const credentials = new FakeCredentials();
  credentials.state = options.credential ?? 'actionable';
  const sender = options.sender ?? new RecordingSender();
  const rateLimiter = options.rateLimiter ?? new FakeEmailSendRateLimiter();
  const outageCircuit =
    options.outageCircuit ?? new FakeEmailProviderOutageCircuit();
  const invitationEmailRateLimiter =
    options.invitationEmailRateLimiter ?? new FakeInvitationEmailRateLimiter();
  if (options.rateReservation !== undefined) {
    rateLimiter.result = options.rateReservation.reserved
      ? { reserved: true }
      : {
          reserved: false,
          retryAfterMs: options.rateReservation.retryAfterMs ?? 5_000,
        };
  }
  const poller = new EmailDeliveryPoller(
    store,
    credentials,
    sealed(options.payload ?? VERIFICATION_PAYLOAD),
    sender,
    rateLimiter,
    outageCircuit,
    options.now ?? ((): Date => NOW),
    { hash: () => TOKEN_HASH },
    {
      owner: 'instance-a',
      ...(options.batchSize === undefined
        ? {}
        : { batchSize: options.batchSize }),
      invitationEmailRateLimiter,
      ...(options.notices === undefined ? {} : { notices: options.notices }),
      ...(options.onTerminalFailure === undefined
        ? {}
        : { onTerminalFailure: options.onTerminalFailure }),
      ...(options.onProviderConfigurationFailure === undefined
        ? {}
        : {
            onProviderConfigurationFailure:
              options.onProviderConfigurationFailure,
          }),
      ...(options.dailySendBudget === undefined
        ? {}
        : { dailySendBudget: options.dailySendBudget }),
      ...(options.onFirstProviderHandoff === undefined
        ? {}
        : { onFirstProviderHandoff: options.onFirstProviderHandoff }),
      ...(options.onProviderMessageIdParseError === undefined
        ? {}
        : {
            onProviderMessageIdParseError:
              options.onProviderMessageIdParseError,
          }),
      ...(options.onUndeliverableKeyHeld === undefined
        ? {}
        : { onUndeliverableKeyHeld: options.onUndeliverableKeyHeld }),
    },
  );
  return {
    poller,
    store,
    credentials,
    sender,
    outageCircuit,
    invitationEmailRateLimiter,
    rateLimiter,
  };
}

export function worstCaseBatchMs(batchSize: number): number {
  return (
    batchSize *
    (EmailDeliveryPoller.ATTEMPT_TIMEOUT_MS +
      EmailDeliveryPoller.REQUEST_OVERHEAD_MS)
  );
}

// (constants above are not referenced by the split specs)
