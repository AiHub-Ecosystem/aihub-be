import type {
  RotateOrganizationApiKeyInput,
  RotatedOrganizationApiKey,
} from './rotate-organization-api-key';

export interface RotateOrganizationApiKeyPort {
  /**
   * Settles rotate admission without rotating, so the presentation layer can
   * gate an idempotency replay on current authority before any stored
   * result is disclosed (#303), mirroring the invitation seam.
   */
  authorize(input: RotateOrganizationApiKeyInput): Promise<void>;
  rotate(
    input: RotateOrganizationApiKeyInput,
  ): Promise<RotatedOrganizationApiKey>;
}

export const ROTATE_ORGANIZATION_API_KEY = Symbol(
  'ROTATE_ORGANIZATION_API_KEY',
);
