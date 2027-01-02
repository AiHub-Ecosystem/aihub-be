import type { TSchema } from '@sinclair/typebox';

import type { ErrorCode } from '@/common/errors/error-code';
import type { DownstreamId } from '@/downstream/downstream.types';
import type {
  CacheControlPolicy,
  OpenApiOperationMetadata,
} from './openapi-operation-metadata';

import { SPEAKING_OPERATIONS } from './operation-catalog-speaking';
import { WRITING_OPERATIONS } from './operation-catalog-writing';

// 'organization' is not an identity scope here and is not coming back.
// Identity scope describes which User Identity form an operation consumes, and
// no non-dispatch Public API Route consumes one: they authenticate with a Bearer
// User Access JWT, a refresh cookie, an API key, or nothing, and take their
// Organization from the route. A route that dispatches nothing lives in
// `public-routes.ts` instead, because widening `OperationId` with non-dispatch
// ids would force a `dispatch()` overload per route (ADR-0059).
type IdentityScope = 'user';
export type IdempotencyMode = 'none' | 'optional' | 'required';
export type MeteringMode = 'model' | 'none';
type ResponseContract = TSchema | 'unresolved';

// The one canonical Task 1 sample chart URL. The AI Writing service fetches
// the image itself, outside the customer's request, so it is published rather
// than signed (ADR-0060). Postman, the integration guide, and the drift guard
// in `operation-catalog.spec.ts` all name this constant; nobody repeats the
// literal.
export const TASK1_SAMPLE_IMAGE_URL =
  'https://s3.wispace.app/ielts-task1/ca95bd4ab522946d';

interface OperationDefBase {
  readonly openApi: OpenApiOperationMetadata;
  readonly cacheControl?: CacheControlPolicy;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly requiredScope: string;
  readonly identityScope: IdentityScope;
  readonly execution: 'sync';
  readonly idempotency: IdempotencyMode;
  readonly family: 'writing' | 'speaking';
  readonly meteringMode: MeteringMode;
  readonly maxBodyBytes: number;
  /** Ceiling on the AI Service response body read for this operation. */
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  readonly downstream: DownstreamId;
  readonly downstreamPath: string;
  /** Opt in only when the downstream contract proves replay cannot duplicate grading. */
  readonly retryAfter503Safe?: true;
  readonly responseContract: ResponseContract;
  /**
   * Public codes this operation's adapter names from a provider failure body
   * (`parseError`). Only these operations publish the codes, so a code one
   * provider can raise is not advertised on every graded route.
   */
  readonly namedDownstreamErrors?: readonly ErrorCode[];
  /**
   * The stored replay body names the End-User, so subject erasure can find it
   * by `end_user_id` (docs/privacy/personal-data-inventory.md, #2259). Set
   * where the operation's replay carries learner content.
   */
  readonly subjectScopedReplay?: true;
  /**
   * Runs the graded-request chain (ADR-0057). Declared per operation on
   * purpose: "every public operation" and "every operation that runs the
   * graded chain" are different sets that happen to coincide today, so this is
   * an explicit membership flag, never derived from route publication.
   */
  readonly graded?: true;
  /**
   * Same-key repeats count against the Organization retry budget. Not derived
   * from `idempotency`: `speaking.v2.question-grading` takes no
   * Idempotency-Key but is admitted with the grading-jobs create key.
   */
  readonly retryBudget?: true;
  /**
   * A confirmed completed replay bypasses exhausted quota without another
   * dispatch or charge. Set where replaying a stored result is safe.
   */
  readonly completedReplaySkipsQuota?: true;
  /**
   * ISO 8601 instant this operation stopped being served, ahead of its major
   * (ADR-0292). Every request answers `410`; the record stays as retirement
   * metadata.
   */
  readonly retiredAt?: string;
}

export type OperationDef = OperationDefBase &
  (
    | {
        readonly method: 'POST';
        readonly contentType: 'application/json' | 'multipart/form-data';
        readonly requestSchema: TSchema;
        readonly pathParamsSchema?: TSchema;
      }
    | {
        readonly method: 'GET';
        readonly contentType?: never;
        readonly requestSchema?: never;
        readonly pathParamsSchema?: TSchema;
        readonly querySchema?: TSchema;
        readonly idempotency: 'none';
        readonly meteringMode: MeteringMode;
        readonly maxBodyBytes: 0;
      }
  );

export const OPERATION_CATALOG = {
  ...WRITING_OPERATIONS,
  ...SPEAKING_OPERATIONS,
} as const satisfies Record<string, OperationDef>;

/**
 * The Scope vocabulary AIHUB publishes. Key creation validates against this so
 * a Scope no operation requires is rejected where the caller can still fix it,
 * rather than becoming a credential that silently grants nothing.
 */
export function publishedScopes(): readonly string[] {
  return [
    ...new Set(
      Object.values(OPERATION_CATALOG).map(
        (operation) => operation.requiredScope,
      ),
    ),
  ];
}

export function publishedEntitlements(): readonly string[] {
  return [
    ...new Set(
      publishedScopes()
        .map((scope) => scope.split('.')[0] ?? '')
        .filter(Boolean),
    ),
  ];
}

type OperationId = keyof typeof OPERATION_CATALOG;

/** Every catalog operation carrying `flag`, in catalog order. */
function flaggedOperations(
  flag: 'graded' | 'retryBudget' | 'completedReplaySkipsQuota',
): readonly OperationId[] {
  const flagged: OperationId[] = [];
  for (const [id, operation] of Object.entries(OPERATION_CATALOG) as readonly [
    OperationId,
    OperationDef,
  ][]) {
    if (operation[flag] === true) flagged.push(id);
  }
  return flagged;
}

/** The operations that run the graded-request chain (ADR-0057). */
export function gradedOperations(): readonly OperationId[] {
  return flaggedOperations('graded');
}

/** The operations whose same-key repeats count against the retry budget. */
export function retryBudgetOperations(): readonly OperationId[] {
  return flaggedOperations('retryBudget');
}

/** The operations whose completed replay may bypass exhausted quota. */
export function completedReplayOperations(): readonly OperationId[] {
  return flaggedOperations('completedReplaySkipsQuota');
}

/** Whether `operation` calls a model and therefore participates in metering. */
export function isModelOperation(operation: OperationId): boolean {
  return OPERATION_CATALOG[operation].meteringMode === 'model';
}

/** Whether `operation` is a GET that calls a model (and therefore refuses HEAD). */
export function isMeteredGetOperation(operation: OperationDef): boolean {
  return operation.method === 'GET' && operation.meteringMode === 'model';
}

/**
 * Public paths of metered GET operations, which do not accept HEAD (ADR-0293).
 * Metered GET operations carry no path parameters, so callers match exact paths
 * directly; `operation-catalog.spec.ts` enforces this invariant.
 */
export function meteredGetPaths(
  catalog: Readonly<Record<string, OperationDef>> = OPERATION_CATALOG,
): ReadonlySet<string> {
  return new Set(
    Object.values(catalog)
      .filter(isMeteredGetOperation)
      .map((operation) => operation.path),
  );
}
