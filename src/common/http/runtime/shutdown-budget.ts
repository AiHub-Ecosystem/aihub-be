import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { PUBLIC_ROUTES } from '@/catalog/public-routes';

// Shutdown budget: ADR-0085 as amended on 2026-11-01 (ADR-0143, Writing /v2
// at 125 s) and by ADR-0262 (a held grading job). `docker-compose.production.yml`
// `stop_grace_period` must be at least requiredStopGraceMs(largest timeout):
//   drain        = the largest request timeout + 15s (in-flight HTTP, then
//                  idempotent work past its response deadline, the final
//                  writes and an email outbox pass)
//   grading job  = the Speaking question-grading timeout (ADR-0262): the BullMQ
//                  worker settles a job it already holds during the drain, so
//                  it runs alongside it rather than after it
//   telemetry    = 5s flush
//   margin       = 10s
// shutdown-budget.spec.ts fails when the compose value falls short.
// Shared policy (#1660): background work may run one full response timeout
// past its response deadline before the hard deadline aborts it. The drain
// budget below is that window plus slack, and Idempotency uses the same policy
// for its hard deadline, so the two values cannot drift apart.
export const BACKGROUND_PAST_RESPONSE_TIMEOUTS = 1;

// Slack past the timeout for the final writes after late work ends.
export const BACKGROUND_SLACK_MS = 15_000;
export const TELEMETRY_FLUSH_MS = 5_000;
export const SHUTDOWN_MARGIN_MS = 10_000;

/** A BullMQ grading job held at shutdown may settle for its full operation timeout (ADR-0262). */
export function gradingJobTermMs(): number {
  return OPERATION_CATALOG['speaking.v2.question-grading'].timeoutMs;
}

export function backgroundHardDeadlineMs(timeoutMs: number): number {
  return timeoutMs * (1 + BACKGROUND_PAST_RESPONSE_TIMEOUTS);
}

export function backgroundDrainMs(timeoutMs: number): number {
  return timeoutMs * BACKGROUND_PAST_RESPONSE_TIMEOUTS + BACKGROUND_SLACK_MS;
}

export function requiredStopGraceMs(timeoutMs: number): number {
  return (
    Math.max(timeoutMs, gradingJobTermMs()) +
    backgroundDrainMs(timeoutMs) +
    TELEMETRY_FLUSH_MS +
    SHUTDOWN_MARGIN_MS
  );
}

export function largestRequestTimeoutMs(): number {
  const routeTimeouts = Object.values(PUBLIC_ROUTES).flatMap((route) =>
    'timeoutMs' in route ? [route.timeoutMs] : [],
  );
  return Math.max(
    ...Object.values(OPERATION_CATALOG).map(({ timeoutMs }) => timeoutMs),
    ...routeTimeouts,
  );
}
