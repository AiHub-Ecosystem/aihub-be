/**
 * Test-only seam for Gateway specs that compose Identity guards and
 * decorators. Runtime Gateway source declares its own shapes and never imports
 * Identity (#2056); these composition fixtures are outside the module tree.
 */
export { ApiKeyUserIdentityGuard } from '@/modules/identity/api-keys/presentation/api-key-user-identity.guard';
export { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/api-key.guard';
export {
  GRADED_REQUEST_GUARDS,
  GRADED_REQUEST_INTERCEPTORS,
  GRADED_REQUEST_OPERATIONS,
} from '@/modules/identity/shared/presentation/graded-request.decorator';
export {
  REQUIRED_API_KEY_SCOPE_METADATA,
  RequireApiKeyScope,
} from '@/modules/identity/shared/presentation/require-api-key-scope.decorator';
export {
  ADDITIONAL_OPERATION_SCOPES_METADATA,
  REQUIRED_OPERATION_METADATA,
} from '@/modules/identity/shared/presentation/require-operation.decorator';
