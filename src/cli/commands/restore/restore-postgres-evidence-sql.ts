export const USAGE_COUNTS_SQL = `
  SELECT organization_id, operation,
         to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
         COUNT(*) FILTER (WHERE outcome = 'success')::bigint AS success,
         COUNT(*) FILTER (WHERE outcome = 'success' AND billable_requests = 1)::bigint AS billable
  FROM usage_records
  WHERE created_at >= $1 AND created_at <= $2
  GROUP BY organization_id, operation, month
  ORDER BY organization_id, operation, month
`;

export const REQUEST_INVENTORY_SQL = `
  SELECT request_id, organization_id, operation, environment, outcome,
         billable_requests, created_at
  FROM usage_records
  WHERE created_at >= $1 AND created_at <= $2
  ORDER BY created_at, request_id
  LIMIT $3
`;

export const REQUEST_INVENTORY_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM usage_records
  WHERE created_at >= $1 AND created_at <= $2
`;

export const DISPATCH_INVENTORY_SQL = `
  SELECT attempt_id::text AS attempt_id, request_id, organization_id, operation,
         environment, outcome, created_at
  FROM dispatch_attempts
  WHERE created_at >= $1 AND created_at <= $2
  ORDER BY created_at, attempt_id
  LIMIT $3
`;

export const DISPATCH_INVENTORY_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM dispatch_attempts
  WHERE created_at >= $1 AND created_at <= $2
`;

export const SANDBOX_RESERVATIONS_SQL = `
  SELECT request_id, organization_id, api_key_id, month_start::text AS month_start,
         pool, status
  FROM sandbox_dispatch_reservations
  WHERE month_start >= $1::date
  ORDER BY request_id
  LIMIT $2
`;

export const SANDBOX_RESERVATIONS_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM sandbox_dispatch_reservations
  WHERE month_start >= $1::date
`;

export const SANDBOX_RESERVATION_ORGANIZATIONS_SQL = `
  SELECT DISTINCT organization_id
  FROM sandbox_dispatch_reservations
  WHERE month_start >= $1::date
  ORDER BY organization_id
`;

export const SANDBOX_ALLOWANCE_SQL = `
  SELECT month_start::text AS month_start, allowance
  FROM sandbox_allowance_defaults
  ORDER BY month_start
`;

export const SANDBOX_OVERRIDES_SQL = `
  SELECT organization_id, month_start::text AS month_start, allowance
  FROM sandbox_allowance_overrides
  ORDER BY organization_id, month_start
`;

export const IDEMPOTENCY_SQL = `
  SELECT operation, COALESCE(organization_id, '') AS organization_id, actor_scope,
         encode(sha256(convert_to(idempotency_key, 'UTF8')), 'hex') AS key_sha256, state, expires_at
  FROM idempotency_records
  WHERE created_at >= $1 OR expires_at >= $1
  ORDER BY organization_id, operation, actor_scope, key_sha256
  LIMIT $2
`;

export const IDEMPOTENCY_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM idempotency_records
  WHERE created_at >= $1 OR expires_at >= $1
`;

export const BILLING_CLOSURES_SQL = `
  SELECT organization_id,
         to_char(billing_month, 'YYYY-MM') AS month,
         operation, billable_requests, adjustment_requests, total_requests,
         closed_by, actor_source, closed_at
  FROM billing_month_closures
  ORDER BY organization_id, billing_month, operation
`;

export const BILLING_ADJUSTMENTS_SQL = `
  SELECT id, organization_id,
         to_char(billing_month, 'YYYY-MM') AS month,
         operation, requests, reason, corrects, actor, actor_source, created_at
  FROM billing_adjustments
  ORDER BY organization_id, billing_month, created_at, id
`;
