import {
  EMAIL_DELIVERY_KINDS,
  EMAIL_KIND_POLICIES,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';

const staleOutcomes = EMAIL_DELIVERY_KINDS.map(
  (kind) => [kind, EMAIL_KIND_POLICIES[kind].staleOutcome] as const,
);
const statusCases = staleOutcomes
  .map(([kind, outcome]) => `WHEN '${kind}' THEN '${outcome.status}'`)
  .join('\n        ');
const failureCodeCases = staleOutcomes
  .map(
    ([kind, outcome]) =>
      `WHEN '${kind}' THEN ${outcome.status === 'failed' ? `'${outcome.errorCode}'` : 'last_error_code'}`,
  )
  .join('\n        ');
const cancellationReasonCases = staleOutcomes
  .map(
    ([kind, outcome]) =>
      `WHEN '${kind}' THEN ${outcome.status === 'cancelled' ? `'${outcome.reason}'` : 'NULL'}`,
  )
  .join('\n        ');

/**
 * Removes queued rows of the given kinds created at or before the cutoff the
 * caller chose for them. Closure confirmations record terminal failure.
 * Other stale requests are cancelled. Both paths erase the queued payload.
 * A row an instance is working on, one with a lease owner and a live lease,
 * is left to that instance. A deferred row has no owner: its lease time only
 * holds it back until its retry time (a Retry-After, a rate wait), so it stays
 * eligible here and is never sent after its credential expires (#1007).
 */
export const SETTLE_STALE_EMAIL_DELIVERY_REQUESTS_SQL = `
  UPDATE email_delivery_requests
  SET status = CASE kind
        ${statusCases}
      END,
      last_error_code = CASE kind
        ${failureCodeCases}
      END,
      cancel_reason = CASE kind
        ${cancellationReasonCases}
      END,
      payload_ciphertext = NULL, completed_at = $1,
      lease_owner = NULL, lease_expires_at = NULL,
      organization_id = NULL, inviter_id = NULL
  WHERE status = 'queued'
    AND kind = ANY($3::text[])
    AND provider_message_id IS NULL
    AND created_at <= $2
    AND (lease_owner IS NULL
         OR lease_expires_at IS NULL
         OR lease_expires_at <= $1)
  RETURNING id, kind, status,
            payload_ciphertext AS "payloadCiphertext", attempts,
            last_attempt_at AS "lastAttemptAt",
            last_error_code AS "lastErrorCode",
            cancel_reason AS "cancelReason",
            created_at AS "createdAt", completed_at AS "completedAt",
            provider_message_id AS "providerMessageId"
`;
