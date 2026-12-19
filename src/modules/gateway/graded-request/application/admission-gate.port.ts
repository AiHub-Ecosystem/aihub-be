import type { OperationId } from '@/catalog/operations/operation-id';
import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import {
  type ConcurrencyLease,
  type ConcurrencyLimiterPort,
} from '@/modules/gateway/admission/application/concurrency-limiter.port';
import type { GradedAdmissionPort } from '@/modules/gateway/admission/application/graded-admission.port';
import type {
  OperationEnvironment,
  OperationSuspensionPort,
  OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/admission/application/operation-suspension.port';
import type { RateLimitStanding } from '@/modules/gateway/admission/application/rate-limiter.port';
import { requireModelOperationEnabled } from '@/modules/gateway/admission/application/require-operation-enabled';
import {
  type AdmitGradedRequestInput,
  admitGradedRequest,
  hasNoProductionAccess,
} from './admit-graded-request';

/** Everything one request must settle before it may dispatch. */
export interface AdmissionGateRequest {
  readonly operation: OperationId;
  readonly environment: OperationEnvironment;
  /** The admission input before outstanding reservations are subtracted. */
  readonly requestedInput: AdmitGradedRequestInput;
  /** The policy quota to enforce; `null` when none applies. */
  readonly quota: number | null;
  /**
   * Quota held by accepted work that is not metered yet (async jobs). It is
   * read only after the suspension check, because ADR-0221 puts suspension
   * before quota reservation.
   */
  readonly countReserved: () => Promise<number>;
  readonly maxConcurrent: number;
}

export type AdmissionGateDecision =
  | {
      readonly kind: 'admitted';
      readonly lease: ConcurrencyLease;
      /** The stored result's quota evidence is unreliable for this request. */
      readonly quotaUnverified: boolean;
      readonly replayBypassedQuota: boolean;
      readonly rate?: RateLimitStanding;
    }
  | {
      readonly kind: 'refused';
      readonly stage: 'rate_limit' | 'retry_budget' | 'concurrency';
      readonly retryAfterMs: number;
      readonly rate?: RateLimitStanding;
    }
  | {
      readonly kind: 'refused';
      readonly stage: 'production_access';
      readonly rate?: RateLimitStanding;
    }
  | {
      readonly kind: 'refused';
      readonly stage: 'quota';
      readonly quota: number;
      readonly rate?: RateLimitStanding;
    };

/**
 * The ordered admission half of the graded chain (ADR-0057, ADR-0221):
 * suspension, then rate limit, retry budget and quota, then one concurrency
 * permit. One port means the engine's ordering contract is testable through
 * a single fake, and the sequence has one owner.
 */
export interface AdmissionGatePort {
  /**
   * Runs the ordered admission. `onQuotaExhausted` is asked only at the quota
   * stage and may keep the request alive for a confirmed completed replay.
   * A refusal is returned, not thrown, so the caller maps it to the public
   * error; an admitted decision carries the lease the caller must finish.
   */
  admit(
    request: AdmissionGateRequest,
    onQuotaExhausted?: () => Promise<boolean>,
  ): Promise<AdmissionGateDecision>;
}

export const ADMISSION_GATE = Symbol('ADMISSION_GATE');

export interface AdmissionGateDependencies {
  readonly admission: GradedAdmissionPort;
  readonly concurrencyLimiter: ConcurrencyLimiterPort;
  readonly operationSuspension: OperationSuspensionPort;
  readonly recordSuspensionRefusal: OperationSuspensionRefusalRecorder;
}

/** The production gate: the chain's steps in their declared order. */
export function createAdmissionGate(
  dependencies: AdmissionGateDependencies,
): AdmissionGatePort {
  return {
    admit: async (request, onQuotaExhausted) => {
      await requireModelOperationEnabled(
        dependencies.operationSuspension,
        request.operation,
        request.environment,
        dependencies.recordSuspensionRefusal,
      );
      // A zero Production quota is not an exhausted quota that next month
      // refills: the Organization has no Production access until an operator
      // grants it. Decided from the stored quota before reservations, rate
      // limiting or the quota counter, so no Redis state changes it
      // (ADR-0271). Only an operation that calls a model is refused, and a
      // confirmed completed replay is still served (ADR-0260), so the replay
      // callback decides as it does at the quota stage.
      const noProductionAccess =
        OPERATION_CATALOG[request.operation].meteringMode === 'model' &&
        hasNoProductionAccess({
          environment: request.environment,
          monthlyRequestQuota: request.requestedInput.monthlyRequestQuota,
        });
      if (noProductionAccess && !((await onQuotaExhausted?.()) ?? false)) {
        return { kind: 'refused', stage: 'production_access' };
      }
      // An unreadable count admits as quota-unverified, never as zero.
      let reservationsUnverified = false;
      let reserved = 0;
      if (request.quota !== null && !noProductionAccess) {
        try {
          reserved = await request.countReserved();
        } catch {
          reservationsUnverified = true;
        }
      }
      const admissionInput: AdmitGradedRequestInput = {
        ...request.requestedInput,
        monthlyRequestQuota:
          request.quota === null ? null : Math.max(0, request.quota - reserved),
      };
      const decision = await admitGradedRequest(
        dependencies.admission,
        admissionInput,
      );
      const rate = decision.rate;
      const rateFields = rate === undefined ? {} : { rate };
      if (
        decision.stage === 'rate_limit' ||
        decision.stage === 'retry_budget'
      ) {
        return {
          kind: 'refused',
          stage: decision.stage,
          retryAfterMs: decision.retryAfterMs,
          ...rateFields,
        };
      }
      let replayBypassedQuota = false;
      if (decision.stage === 'quota') {
        if (!((await onQuotaExhausted?.()) ?? false)) {
          return {
            kind: 'refused',
            stage: 'quota',
            quota: decision.quota,
            ...rateFields,
          };
        }
        replayBypassedQuota = true;
      }
      const concurrency = await dependencies.concurrencyLimiter.acquire({
        organizationId: request.requestedInput.organizationId,
        maxConcurrent: request.maxConcurrent,
        requestId: request.requestedInput.requestId,
        environment: request.environment,
      });
      if (!concurrency.allowed) {
        return {
          kind: 'refused',
          stage: 'concurrency',
          retryAfterMs: concurrency.retryAfterMs,
          ...rateFields,
        };
      }
      const quotaUnverified =
        !replayBypassedQuota &&
        ((decision.stage === 'admitted' && decision.quotaUnverified === true) ||
          reservationsUnverified);
      return {
        kind: 'admitted',
        lease: concurrency.lease,
        quotaUnverified,
        replayBypassedQuota,
        ...rateFields,
      };
    },
  };
}
