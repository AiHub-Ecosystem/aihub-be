import type {
  CreateOrganizationApiKeyInput,
  CreatedOrganizationApiKey,
} from './create-organization-api-key';

export interface CreateOrganizationApiKeyPort {
  /**
   * Settles create admission without minting, so the presentation layer can
   * gate an idempotency replay on current authority before any stored
   * result is disclosed (#303), mirroring the invitation seam.
   */
  authorize(input: CreateOrganizationApiKeyInput): Promise<void>;
  create(
    input: CreateOrganizationApiKeyInput,
  ): Promise<CreatedOrganizationApiKey>;
}

export const CREATE_ORGANIZATION_API_KEY = Symbol(
  'CREATE_ORGANIZATION_API_KEY',
);
