import { registerEmailDeliveryMetrics } from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';

export const EMAIL_DELIVERY_KINDS = [
  'verification_email',
  'password_reset_email',
  'organization_invite_email',
  'mfa_enabled_notification',
  'mfa_removed_notification',
  'api_key_near_expiry_notification',
] as const;
export const EMAIL_BACKPRESSURE_KINDS = EMAIL_DELIVERY_KINDS.slice(0, 3);

registerEmailDeliveryMetrics(EMAIL_DELIVERY_KINDS, EMAIL_BACKPRESSURE_KINDS);
