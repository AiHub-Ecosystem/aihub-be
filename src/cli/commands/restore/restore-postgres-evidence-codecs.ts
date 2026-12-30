import type { RawRowCodecs } from '@/modules/persistence/persistence.module';
import { nullableRawValue, rawValue } from './restore-postgres-codecs';

export const USAGE_COUNT_CODECS: RawRowCodecs = {
  organization_id: rawValue('text'),
  operation: rawValue('text'),
  month: rawValue('text'),
  success: rawValue('bigint'),
  billable: rawValue('bigint'),
};
export const REQUEST_INVENTORY_CODECS: RawRowCodecs = {
  request_id: rawValue('text'),
  organization_id: rawValue('text'),
  operation: rawValue('text'),
  environment: rawValue('text'),
  outcome: rawValue('text'),
  billable_requests: rawValue('integer'),
  created_at: rawValue('timestamp with time zone'),
};
export const DISPATCH_INVENTORY_CODECS: RawRowCodecs = {
  attempt_id: rawValue('text'),
  request_id: rawValue('text'),
  organization_id: rawValue('text'),
  operation: rawValue('text'),
  environment: rawValue('text'),
  outcome: nullableRawValue('text'),
  created_at: rawValue('timestamp with time zone'),
};
export const TOTAL_CODECS: RawRowCodecs = { total: rawValue('bigint') };
export const SANDBOX_RESERVATION_CODECS: RawRowCodecs = {
  request_id: rawValue('text'),
  organization_id: rawValue('text'),
  api_key_id: nullableRawValue('text'),
  month_start: rawValue('text'),
  pool: rawValue('text'),
  status: rawValue('text'),
};
export const ORGANIZATION_CODECS: RawRowCodecs = {
  organization_id: rawValue('text'),
};
export const ALLOWANCE_DEFAULT_CODECS: RawRowCodecs = {
  month_start: rawValue('text'),
  allowance: rawValue('integer'),
};
export const ALLOWANCE_OVERRIDE_CODECS: RawRowCodecs = {
  organization_id: rawValue('text'),
  month_start: rawValue('text'),
  allowance: rawValue('integer'),
};
export const IDEMPOTENCY_CODECS: RawRowCodecs = {
  operation: rawValue('text'),
  organization_id: rawValue('text'),
  actor_scope: rawValue('text'),
  key_sha256: rawValue('text'),
  state: rawValue('text'),
  expires_at: rawValue('timestamp with time zone'),
};
export const BILLING_CLOSURE_CODECS: RawRowCodecs = {
  organization_id: rawValue('text'),
  month: rawValue('text'),
  operation: rawValue('text'),
  billable_requests: rawValue('integer'),
  adjustment_requests: rawValue('integer'),
  total_requests: rawValue('integer'),
  closed_by: rawValue('text'),
  actor_source: rawValue('text'),
  closed_at: rawValue('timestamp with time zone'),
};
export const BILLING_ADJUSTMENT_CODECS: RawRowCodecs = {
  id: rawValue('text'),
  organization_id: rawValue('text'),
  month: rawValue('text'),
  operation: rawValue('text'),
  requests: rawValue('integer'),
  reason: rawValue('text'),
  corrects: rawValue('jsonb'),
  actor: rawValue('text'),
  actor_source: rawValue('text'),
  created_at: rawValue('timestamp with time zone'),
};
