import {
  EMAIL_KIND_POLICIES,
  type EmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import { normalizeEmail } from '@/modules/auth/public/local-auth';
import type { AccountErasureSubject } from '@/modules/auth/shared/application/user-account-erasure.port';

// #654 owns producing this distinct kind and clearing its payload at terminal disposition.
export const ACCOUNT_CLOSURE_CONFIRMATION_KIND =
  'account_closure_confirmation_email';

type EmailErasureAction =
  | 'keep'
  | 'cancel'
  | 'invalid'
  | { readonly rewrite: string };

export function accountEmailErasureAction(
  kind: EmailDeliveryKind,
  payload: unknown,
  inviterId: string | null,
  subject: AccountErasureSubject,
): EmailErasureAction {
  if (!EMAIL_KIND_POLICIES[kind].handler.isPayload(payload)) {
    return 'invalid';
  }
  const fields: Readonly<Record<string, unknown>> = payload;
  if (kind === 'api_key_near_expiry_notification') {
    return fields['userAccountId'] === subject.id ? 'cancel' : 'keep';
  }
  const email = fields['email'];
  if (typeof email !== 'string') return 'invalid';
  try {
    if (subject.canonicalEmails.includes(normalizeEmail(email)))
      return 'cancel';
  } catch {
    return 'invalid';
  }
  const inviterUsername = fields['inviterUsername'];
  if (
    kind === 'organization_invite_email' &&
    typeof inviterUsername === 'string' &&
    (inviterId === null
      ? inviterUsername === subject.username
      : inviterId === subject.id) &&
    inviterUsername !== subject.placeholder
  ) {
    return {
      rewrite: JSON.stringify({
        ...payload,
        inviterUsername: subject.placeholder,
      }),
    };
  }
  return 'keep';
}
