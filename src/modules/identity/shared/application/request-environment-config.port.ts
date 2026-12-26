import type { RuntimeConfiguration } from '@/config/runtime-configuration';

/**
 * The settings presentation reads when it decides which Environment a
 * request belongs to. It is a narrow view of the one validated snapshot.
 */
export type RequestEnvironmentConfig = Pick<
  RuntimeConfiguration,
  | 'NODE_ENV'
  | 'AIHUB_ALLOW_UNAUTHENTICATED_DEV'
  | 'AIHUB_RUNTIME_DATABASE_SCOPE'
  | 'AIHUB_PRODUCTION_HOST'
  | 'AIHUB_STAGING_HOST'
  | 'AIHUB_DEVELOPMENT_HOST'
  | 'AIHUB_SANDBOX_HOST'
> &
  Partial<
    Pick<
      RuntimeConfiguration,
      | 'AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID'
      | 'AIHUB_SANDBOX_TRIAL_APPROVED_MONTH'
      | 'AIHUB_WRITING_EMBED_SESSIONS_ENABLED'
    >
  >;

export const REQUEST_ENVIRONMENT_CONFIG = Symbol('REQUEST_ENVIRONMENT_CONFIG');
