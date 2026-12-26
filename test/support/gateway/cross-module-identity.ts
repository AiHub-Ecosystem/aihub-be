/**
 * Test-only seam for Gateway specs that compose Identity guards,
 * decorators, and test doubles for Identity ports. Runtime Gateway source declares its own shapes and never imports
 * Identity (#2056); these composition fixtures are outside the module tree.
 */
export { ApiKeyUserIdentityGuard } from '@/modules/identity/api-keys/presentation/guards/api-key-user-identity.guard';
export { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
export {
  SandboxApiKeyGuard,
  SandboxDemoKeyValidationGuard,
} from '@/modules/identity/api-keys/public/api-key-guards';
export { SandboxManagementGuard } from '@/modules/identity/shared/presentation/sandbox-management.guard';
export { SandboxTrialClientGuard } from '@/modules/identity/sandbox-trial/presentation/sandbox-trial-client.guard';
export {
  OptionalWebSessionClientGuard,
  WebSessionClientGuard,
} from '@/modules/auth/web-sessions/presentation/guards/web-session-client.guard';
export { UserAccessJwtGuard } from '@/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard';
export {
  PRACTICE_CONTENT_API_KEY_SCOPES,
  PracticeContentApiKeyGuard,
} from '@/modules/identity/public/practice-content-api-key-guard';
export { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
export { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
export {
  GRADED_REQUEST_GUARDS,
  GRADED_REQUEST_INTERCEPTORS,
  GRADED_REQUEST_OPERATIONS,
} from '@/modules/identity/shared/presentation/access-control/graded-request.decorator';
export {
  REQUIRED_API_KEY_SCOPE_METADATA,
  RequireApiKeyScope,
} from '@/modules/identity/shared/presentation/access-control/require-api-key-scope.decorator';
export {
  ADDITIONAL_OPERATION_SCOPES_METADATA,
  REQUIRED_OPERATION_METADATA,
} from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
export {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
  type ApiKeyRecord,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
export {
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
