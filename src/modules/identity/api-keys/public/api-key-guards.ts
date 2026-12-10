/**
 * The API-key presentation guards and helpers other Identity features
 * compose (#1528). Ownership stays with api-keys presentation; this facade
 * is the seam cross-feature consumers import.
 */
export { forwardedVisitorIp } from '@/modules/identity/api-keys/presentation/authenticate-api-key';
export { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
export { SandboxApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/sandbox-api-key.guard';
export { SandboxDemoKeyValidationGuard } from '@/modules/identity/api-keys/presentation/guards/sandbox-demo-key-validation.guard';
