import { AppError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import type { RequestContext } from '@/common/request-context/request-context';
import { Value } from '@sinclair/typebox/value';

import { OrganizationIdSchema } from '@/contracts/organization/organization-id';
import type { DownstreamIdentityHeaders } from '@/downstream/downstream.types';
import {
  invalidDeclaredUserId,
  isEndUserId,
} from '@/modules/identity/public/end-user-id';

const IDENTITY_CONTEXT_ERROR_CODE = 'INTERNAL_ERROR';

export function requiredEndUserId(context: RequestContext): string {
  const userId = context.userId;
  if (userId === undefined || userId.trim().length === 0) {
    throw userIdentityRequired();
  }
  if (!isEndUserId(userId)) {
    throw invalidDeclaredUserId();
  }
  return userId;
}

/**
 * ADR-0140 decision 2: the same identity header contract reaches both AI
 * Service families; Writing v3 replaces only the Organization header value.
 */
export function requiredDownstreamIdentityHeaders(
  context: RequestContext,
): DownstreamIdentityHeaders {
  const organizationId = context.organizationId;
  if (
    organizationId === undefined ||
    !Value.Check(OrganizationIdSchema, organizationId)
  ) {
    throw new AppError({
      code: IDENTITY_CONTEXT_ERROR_CODE,
      message: 'Downstream identity context is incomplete',
      retryable: false,
    });
  }

  const identityMode = context.identityMode;
  if (identityMode !== 'declared_id' && identityMode !== 'signed_assertion') {
    throw new AppError({
      code: IDENTITY_CONTEXT_ERROR_CODE,
      message: 'Downstream identity context is incomplete',
      retryable: false,
    });
  }

  return {
    'x-aihub-organization-id': organizationId,
    'x-aihub-user-id': requiredEndUserId(context),
    'x-aihub-user-identity-mode': identityMode,
  };
}
