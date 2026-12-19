import { UseGuards, UseInterceptors } from '@nestjs/common';

import { gradedOperations } from '@/catalog/operations/operation-catalog';
import { SuccessEnvelopeInterceptor } from '@/modules/gateway/graded-request/presentation/success-envelope.interceptor';
import { ApiKeyGuard } from '@/modules/identity/api-keys/public/api-key-guards';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';

/**
 * The operations that run the graded-request chain, read from the catalog's
 * explicit `graded` membership flag (ADR-0057). The flag is declared per
 * operation on purpose: "every public operation" and "every operation that
 * runs the graded chain" are different sets that happen to coincide today, so
 * this is never derived from route publication.
 */
export const GRADED_REQUEST_OPERATIONS = gradedOperations();

/**
 * Authentication stays in the Nest chain. The pipeline engine handles the
 * ordered admission and concurrency steps from the controller's explicit input.
 */
export const GRADED_REQUEST_GUARDS = [ApiKeyGuard, UserIdentityGuard] as const;

/**
 * The response side of the same chain. SuccessEnvelopeInterceptor shapes
 * the public response.
 */
export const GRADED_REQUEST_INTERCEPTORS = [
  SuccessEnvelopeInterceptor,
] as const;

/**
 * Applies the whole graded-request chain to a controller. Because the decorator
 * applies the entire declared list, a graded route cannot subscript into or
 * rearrange the order the way it could with a bare exported array.
 */
export function GradedRequest(): ClassDecorator {
  return (target) => {
    UseGuards(...GRADED_REQUEST_GUARDS)(target);
    UseInterceptors(...GRADED_REQUEST_INTERCEPTORS)(target);
  };
}
