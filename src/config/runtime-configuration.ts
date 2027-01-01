import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';

import { registerAs } from '@nestjs/config';
import { type TSchema, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { internalError } from '@/common/errors/app-error';
import {
  AIHUB_ENVIRONMENT,
  type AihubEnvironment,
} from '@/common/request-context/aihub-environment';
import {
  type AiServiceRecoveryPhases,
  parseAiServiceRecoveryPhases,
} from '@/config/ai-service-recovery-ramp';
import { parseCustomerWebBaseUrl } from '@/config/customer-web-base-url';
import { LEGAL_DOCUMENT_VERSION_PATTERN } from '@/modules/auth/public/legal-acceptance';

type RuntimeMode = 'development' | 'test' | 'staging' | 'production';
type RuntimeKind = 'string' | 'number' | 'boolean' | 'enum';

interface RuntimeField {
  readonly kind: RuntimeKind;
  readonly defaultValue?: string | number | boolean;
  readonly values?: readonly string[];
  readonly requiredIn?: readonly RuntimeMode[];
  /** Require env-mode values, limited to requiredIn when modes are specified. */
  readonly requiredWhenSecretSource?: boolean;
  readonly secret?: boolean;
  readonly allowEmpty?: boolean;
  readonly pattern?: string;
  readonly format?: 'url' | 'uri' | 'hostname' | 'ip' | 'absolute-path';
  readonly minValue?: number;
  readonly maxValue?: number;
  /** A number field that accepts fractions; every other number is an integer. */
  readonly fractional?: boolean;
}

const MODES = ['development', 'test', 'staging', 'production'] as const;
const PROD_MODES = ['staging', 'production'] as const;

export const DEFAULT_SEAWEEDFS_ENDPOINT = 'https://s3.wispace.app';
export const DEFAULT_SEAWEEDFS_REGION = 'us-east-1';
export const DEFAULT_SEAWEEDFS_SAMPLE_BUCKET = 'aihub-speaking-samples';

export const PUBLIC_API_SERVERS = [
  {
    environment: 'production',
    hostname: 'api.aihubproduction.com',
    description: 'AIHUB API; the API key selects Production or Sandbox',
  },
  {
    environment: 'sandbox',
    hostname: 'sandbox.aihubproduction.com',
    description: 'Sandbox only, for existing integrations',
  },
] as const satisfies readonly {
  readonly environment: AihubEnvironment;
  readonly hostname: string;
  readonly description: string;
}[];

const fields = {
  NODE_ENV: { kind: 'enum', values: MODES, defaultValue: 'production' },
  PORT: { kind: 'number', defaultValue: 3000, minValue: 0, maxValue: 65535 },
  UV_THREADPOOL_SIZE: { kind: 'number', defaultValue: 4, minValue: 1 },
  AIHUB_AUTH_ARGON2_MAX_CONCURRENCY: {
    kind: 'number',
    defaultValue: 2,
    minValue: 1,
  },
  AIHUB_QUOTA_SCRUBBER_INTERVAL_MS: {
    kind: 'number',
    defaultValue: 300_000,
    minValue: 1_000,
  },
  AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_ABS: {
    kind: 'number',
    defaultValue: 0,
    minValue: 0,
  },
  AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_PERCENT: {
    kind: 'number',
    defaultValue: 5,
    minValue: 0,
    maxValue: 100,
  },
  LOG_LEVEL: {
    kind: 'enum',
    values: ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'],
    defaultValue: 'info',
  },
  OTEL_SERVICE_NAME: { kind: 'string', defaultValue: 'aihub-be' },
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: {
    kind: 'string',
    allowEmpty: true,
    format: 'url',
  },
  // A Sentry DSN is a public key by design, not a credential: it stays out of
  // the secret-field handling so hosts can supply it through the normal
  // environment file (#465).
  // No format:'url': a DSN carries its public key as URL userinfo, which the
  // generic URL validator rejects. validateSentryDsn enforces HTTPS instead.
  SENTRY_DSN: {
    kind: 'string',
    allowEmpty: true,
  },
  AIHUB_DEPLOYED_REVISION: {
    kind: 'string',
    allowEmpty: true,
  },
  AIHUB_ALLOW_UNAUTHENTICATED_DEV: {
    kind: 'boolean',
    defaultValue: false,
  },
  AIHUB_RUNTIME_SECRET_SOURCE: {
    kind: 'enum',
    values: ['env', 'agent-file'],
  },
  AIHUB_RUNTIME_SECRETS_FILE: { kind: 'string' },
  AIHUB_AUTH_MFA_SECRETS_FILE: {
    kind: 'string',
    requiredIn: PROD_MODES,
  },
  AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: { kind: 'string' },
  AIHUB_EMAIL_WAL_SECRETS_FILE: {
    kind: 'string',
    requiredIn: PROD_MODES,
  },
  AIHUB_RUNTIME_DATABASE_SCOPE: {
    kind: 'enum',
    values: ['production', 'sandbox'],
    defaultValue: 'production',
    requiredIn: PROD_MODES,
  },
  AIHUB_TERMS_VERSION: {
    kind: 'string',
    defaultValue: '2026-01-01-dev',
    requiredIn: PROD_MODES,
    pattern: LEGAL_DOCUMENT_VERSION_PATTERN,
  },
  AIHUB_PRIVACY_POLICY_VERSION: {
    kind: 'string',
    defaultValue: '2026-01-01-dev',
    requiredIn: PROD_MODES,
    pattern: LEGAL_DOCUMENT_VERSION_PATTERN,
  },
  AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT: {
    kind: 'number',
    defaultValue: 6,
    minValue: 0,
    maxValue: 2_147_483_647,
  },
  AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT: {
    kind: 'number',
    defaultValue: 12,
    minValue: 0,
    maxValue: 2_147_483_647,
  },
  AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS: {
    kind: 'number',
    defaultValue: 300,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  // Zero enters mean disabled. Compose sets the measured values for Production
  // only (ADR-0280).
  AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS: {
    kind: 'number',
    defaultValue: 0,
    minValue: 0,
    maxValue: 2_147_483_647,
  },
  AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS: {
    kind: 'number',
    defaultValue: 0,
    minValue: 0,
    maxValue: 2_147_483_647,
  },
  AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES: {
    kind: 'number',
    fractional: true,
    defaultValue: 0,
    minValue: 0,
    maxValue: 2, // Largest finite stall CPU histogram boundary.
  },
  AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO: {
    kind: 'number',
    fractional: true,
    defaultValue: 0,
    minValue: 0,
    maxValue: 1,
  },
  AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO: {
    kind: 'number',
    fractional: true,
    defaultValue: 0,
    minValue: 0,
    maxValue: 1,
  },
  AIHUB_PROCESS_PRESSURE_HOLD_MS: {
    kind: 'number',
    defaultValue: 20_000,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  AIHUB_PROCESS_PRESSURE_SAMPLE_MS: {
    kind: 'number',
    defaultValue: 1_000,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  // Counts what would be refused and refuses nothing (ADR-0280 decision 7).
  AIHUB_PROCESS_PRESSURE_COUNT_ONLY: {
    kind: 'boolean',
    defaultValue: false,
  },
  AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID: {
    kind: 'string',
    pattern: '^org_[A-Za-z0-9][A-Za-z0-9_-]*$',
  },
  AIHUB_SANDBOX_TRIAL_APPROVED_MONTH: {
    kind: 'string',
    pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$',
  },
  AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT: {
    kind: 'number',
    defaultValue: 500,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT: {
    kind: 'number',
    defaultValue: 10,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE: {
    kind: 'number',
    defaultValue: 100,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  AIHUB_SANDBOX_ORGANIZATION_MAX_CONCURRENT: {
    kind: 'number',
    defaultValue: 1,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  AIHUB_SANDBOX_ENVIRONMENT_MAX_CONCURRENT: {
    kind: 'number',
    defaultValue: 10,
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  AIHUB_DATABASE_POOLER_ENABLED: {
    kind: 'boolean',
    defaultValue: false,
  },
  AIHUB_POSTGRES_ADMISSION_CONNECTIONS: {
    kind: 'number',
    minValue: 1,
    maxValue: 2_147_483_647,
  },
  AIHUB_POSTGRES_POOL_MAX_RUNTIME: { kind: 'number', minValue: 1 },
  AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE: { kind: 'number', minValue: 1 },
  AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ: {
    kind: 'number',
    minValue: 1,
  },
  AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET: {
    kind: 'number',
    minValue: 1,
  },
  /**
   * ADR-0123: verification tokens issued while this is true need the
   * registration password to verify. Leave it false until the Customer Web
   * sends the password, then turn it on.
   */
  AIHUB_EMAIL_VERIFICATION_REQUIRES_PASSWORD: {
    kind: 'boolean',
    defaultValue: false,
  },
  AIHUB_USER_ACCESS_ISSUER: {
    kind: 'string',
    requiredIn: MODES,
    format: 'url',
  },
  /**
   * DPoP sender-constraining of web-session User Access JWTs: `off` accepts
   * Bearer only, `verify` also accepts DPoP and keeps Bearer, `enforce`
   * requires DPoP for web-session tokens. Turn on `enforce` only after Bearer
   * traffic from the Customer Web is gone.
   */
  AIHUB_DPOP_MODE: {
    kind: 'enum',
    values: ['off', 'verify', 'enforce'],
    defaultValue: 'off',
  },
  AIHUB_PRODUCTION_HOST: {
    kind: 'string',
    format: 'hostname',
  },
  AIHUB_TRUSTED_PROXY_IP: {
    kind: 'string',
    requiredIn: MODES,
    format: 'ip',
  },
  // Optional. When set the app also serves on this Unix socket, trusts only
  // that peer for forwarded addresses, and keeps its TCP listener on loopback.
  AIHUB_LISTEN_SOCKET: { kind: 'string', format: 'absolute-path' },
  AIHUB_STAGING_HOST: { kind: 'string', format: 'hostname' },
  AIHUB_DEVELOPMENT_HOST: { kind: 'string', format: 'hostname' },
  AIHUB_SANDBOX_HOST: { kind: 'string', format: 'hostname' },
  AIHUB_SANDBOX_ORG_IDS: { kind: 'string' },
  DATABASE_URL: {
    kind: 'string',
    secret: true,
    format: 'uri',
    requiredIn: PROD_MODES,
  },
  CONTROL_PLANE_DATABASE_URL: { kind: 'string', secret: true, format: 'uri' },
  CONTROL_PLANE_READ_DATABASE_URL: {
    kind: 'string',
    secret: true,
    format: 'uri',
  },
  AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL: {
    kind: 'string',
    secret: true,
    format: 'uri',
    requiredIn: PROD_MODES,
  },
  AIHUB_EMAIL_WAL_DATABASE_URL: {
    kind: 'string',
    secret: true,
    format: 'uri',
    requiredIn: PROD_MODES,
  },
  REDIS_URL: {
    kind: 'string',
    secret: true,
    format: 'uri',
    requiredIn: PROD_MODES,
  },
  AIHUB_IDENTITY_CACHE_HMAC_KEY: { kind: 'string', secret: true },
  AIHUB_EMAIL_SEND_RATE_REDIS_URL: {
    kind: 'string',
    secret: true,
    format: 'uri',
    requiredIn: PROD_MODES,
  },
  AIHUB_EMAIL_SEND_RATE_LIMIT: {
    kind: 'number',
    minValue: 1,
    requiredIn: PROD_MODES,
  },
  AIHUB_EMAIL_SEND_RATE_DURATION_MS: {
    kind: 'number',
    minValue: 1,
    requiredIn: PROD_MODES,
  },
  // Off unless the phase map is present. Phases without the dedicated Redis
  // URL, or an invalid phase map, fail startup validation below; a URL alone
  // is valid and leaves the gate off without connecting.
  AIHUB_BREAKER_RECOVERY_REDIS_URL: {
    kind: 'string',
    secret: true,
    format: 'uri',
  },
  AIHUB_BREAKER_RECOVERY_PHASES: {
    kind: 'string',
    allowEmpty: true,
  },
  AIHUB_EMAIL_DAILY_SEND_BUDGET: {
    kind: 'number',
    minValue: 1,
    maxValue: 2_147_483_647,
    requiredIn: PROD_MODES,
  },
  AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID: {
    kind: 'string',
    pattern: '^org_[A-Za-z0-9][A-Za-z0-9_-]*$',
  },
  AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS: {
    kind: 'string',
    pattern: '^org_[A-Za-z0-9][A-Za-z0-9_-]*(,org_[A-Za-z0-9][A-Za-z0-9_-]*)*$',
  },
  AIHUB_SANDBOX_WRITING_PRACTICE_URL: {
    kind: 'string',
    format: 'url',
  },
  AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN: {
    kind: 'boolean',
    defaultValue: false,
  },
  AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE: {
    kind: 'string',
    format: 'absolute-path',
  },
  DOWNSTREAM_AI_WRITING_URL: {
    kind: 'string',
    requiredIn: PROD_MODES,
    format: 'url',
  },
  DOWNSTREAM_AI_SPEAKING_URL: {
    kind: 'string',
    requiredIn: PROD_MODES,
    format: 'url',
  },
  AIHUB_LEGACY_BACKEND_URL: {
    kind: 'string',
    defaultValue: 'https://backend.aihubproduction.com',
    format: 'url',
  },
  // Local env-mode value only; agent-file mode reads the optional Vault bundle.
  AIHUB_LEGACY_BACKEND_INTERNAL_KEY: {
    kind: 'string',
    secret: true,
  },
  // Retired by ADR-0289: AIHUB no longer sends it to AI Writing.
  DOWNSTREAM_AI_WRITING_TOKEN: {
    kind: 'string',
    secret: true,
  },
  DOWNSTREAM_AI_SPEAKING_CLIENT_ID: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  DOWNSTREAM_AI_SPEAKING_SECRET_KEY: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  RESEND_API_KEY: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  RESEND_WEBHOOK_SECRET: {
    kind: 'string',
    secret: true,
  },
  RESEND_FROM: { kind: 'string', requiredIn: PROD_MODES },
  CUSTOMER_WEB_BASE_URL: {
    kind: 'string',
    format: 'url',
  },
  AIHUB_USER_ACCESS_JWT_PRIVATE_KEY: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  AIHUB_USER_ACCESS_JWT_KID: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  // Local env-mode value only; agent-file mode validates the Vault bundle.
  AIHUB_WEB_SESSION_CLIENT_SECRET: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
    requiredIn: PROD_MODES,
  },
  EMAIL_OUTBOX_CURRENT_KEY_ID: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  EMAIL_OUTBOX_KEYS: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  AIHUB_AUTH_MFA_CURRENT_KEY_ID: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  AIHUB_AUTH_MFA_KEYS: {
    kind: 'string',
    secret: true,
    requiredWhenSecretSource: true,
  },
  SEAWEEDFS_ENDPOINT_URL: {
    kind: 'string',
    defaultValue: DEFAULT_SEAWEEDFS_ENDPOINT,
    format: 'url',
  },
  SEAWEEDFS_BUCKET: {
    kind: 'string',
    defaultValue: DEFAULT_SEAWEEDFS_SAMPLE_BUCKET,
  },
  SEAWEEDFS_REGION: { kind: 'string', defaultValue: DEFAULT_SEAWEEDFS_REGION },
  SEAWEEDFS_USER_ASSET_BUCKET: { kind: 'string' },
  SEAWEEDFS_USER_ASSET_STAGING_BUCKET: { kind: 'string', allowEmpty: true },
  SEAWEEDFS_AUDIO_ASSET_BUCKET: { kind: 'string' },
  SEAWEEDFS_CHART_STAGING_BUCKET: { kind: 'string', allowEmpty: true },
  SEAWEEDFS_CHART_PUBLIC_BUCKET: { kind: 'string', allowEmpty: true },
  SEAWEEDFS_WRITING_EMBED_BUCKET: { kind: 'string', allowEmpty: true },
  AIHUB_WRITING_EMBED_BUNDLE_VERSION: { kind: 'string', allowEmpty: true },
  AIHUB_WRITING_EMBED_SESSIONS_ENABLED: {
    kind: 'boolean',
    defaultValue: false,
  },
  AIHUB_CHART_PUBLIC_BASE_URL: {
    kind: 'string',
    allowEmpty: true,
    format: 'url',
  },
  SEAWEEDFS_ACCESS_KEY_ID: { kind: 'string', secret: true },
  SEAWEEDFS_SECRET_ACCESS_KEY: { kind: 'string', secret: true },
  AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY: { kind: 'string', secret: true },
  AIHUB_SANDBOX_ASSERTION_KID: { kind: 'string', secret: true },
} as const satisfies Record<string, RuntimeField>;

type FieldMap = typeof fields;
type RuntimeFieldName = keyof FieldMap;
type FieldValue<F> = F extends { readonly kind: 'number' }
  ? number
  : F extends { readonly kind: 'boolean' }
    ? boolean
    : F extends {
          readonly kind: 'enum';
          readonly values: readonly (infer Value extends string)[];
        }
      ? Value
      : string;

type RuntimeEnvironmentConfiguration = Readonly<{
  [K in keyof FieldMap]: FieldMap[K] extends { readonly defaultValue: unknown }
    ? FieldValue<FieldMap[K]>
    : FieldValue<FieldMap[K]> | undefined;
}>;

export type RuntimeConfiguration = RuntimeEnvironmentConfiguration &
  Readonly<{
    identityCacheHmacKey: Buffer | undefined;
    aiServiceRecoveryPhases: AiServiceRecoveryPhases | undefined;
  }>;

type SecretFieldNames = {
  [K in keyof FieldMap]: FieldMap[K] extends { readonly secret: true }
    ? K
    : never;
}[keyof FieldMap];

export type PublicRuntimeConfiguration = Omit<
  RuntimeConfiguration,
  SecretFieldNames | 'identityCacheHmacKey' | 'aiServiceRecoveryPhases'
>;

type RuntimeFieldGroups = Record<string, readonly RuntimeFieldName[]>;

function defineRuntimeFieldGroups<const Groups extends RuntimeFieldGroups>(
  groups: Groups,
  ..._missing: Exclude<
    RuntimeFieldName,
    Groups[keyof Groups][number]
  > extends never
    ? []
    : [never]
): Groups {
  return groups;
}

const runtimeFieldGroups = defineRuntimeFieldGroups({
  runtime: [
    'NODE_ENV',
    'PORT',
    'UV_THREADPOOL_SIZE',
    'AIHUB_AUTH_ARGON2_MAX_CONCURRENCY',
    'AIHUB_QUOTA_SCRUBBER_INTERVAL_MS',
    'AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_ABS',
    'AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_PERCENT',
    'LOG_LEVEL',
    'OTEL_SERVICE_NAME',
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'SENTRY_DSN',
    'AIHUB_DEPLOYED_REVISION',
    'AIHUB_ALLOW_UNAUTHENTICATED_DEV',
    'AIHUB_RUNTIME_SECRET_SOURCE',
    'AIHUB_RUNTIME_SECRETS_FILE',
    'AIHUB_AUTH_MFA_SECRETS_FILE',
    'AIHUB_RUNTIME_CONNECTION_SECRETS_FILE',
    'AIHUB_RUNTIME_DATABASE_SCOPE',
    'AIHUB_WRITING_EMBED_SESSIONS_ENABLED',
    'AIHUB_TERMS_VERSION',
    'AIHUB_PRIVACY_POLICY_VERSION',
    'AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT',
    'AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT',
    'AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS',
    'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS',
    'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS',
    'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES',
    'AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO',
    'AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO',
    'AIHUB_PROCESS_PRESSURE_HOLD_MS',
    'AIHUB_PROCESS_PRESSURE_SAMPLE_MS',
    'AIHUB_PROCESS_PRESSURE_COUNT_ONLY',
    'AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID',
    'AIHUB_SANDBOX_TRIAL_APPROVED_MONTH',
    'AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT',
    'AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT',
    'AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE',
    'AIHUB_SANDBOX_ORGANIZATION_MAX_CONCURRENT',
    'AIHUB_SANDBOX_ENVIRONMENT_MAX_CONCURRENT',
    'AIHUB_DATABASE_POOLER_ENABLED',
    'AIHUB_EMAIL_VERIFICATION_REQUIRES_PASSWORD',
    'AIHUB_USER_ACCESS_ISSUER',
    'AIHUB_DPOP_MODE',
    'AIHUB_PRODUCTION_HOST',
    'AIHUB_TRUSTED_PROXY_IP',
    'AIHUB_LISTEN_SOCKET',
    'AIHUB_STAGING_HOST',
    'AIHUB_DEVELOPMENT_HOST',
    'AIHUB_SANDBOX_HOST',
    'AIHUB_SANDBOX_ORG_IDS',
  ],
  connections: [
    'AIHUB_POSTGRES_ADMISSION_CONNECTIONS',
    'AIHUB_POSTGRES_POOL_MAX_RUNTIME',
    'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE',
    'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ',
    'AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET',
    'DATABASE_URL',
    'CONTROL_PLANE_DATABASE_URL',
    'CONTROL_PLANE_READ_DATABASE_URL',
    'AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL',
    'AIHUB_EMAIL_WAL_DATABASE_URL',
    'AIHUB_EMAIL_WAL_SECRETS_FILE',
    'REDIS_URL',
    'AIHUB_IDENTITY_CACHE_HMAC_KEY',
    'AIHUB_EMAIL_SEND_RATE_REDIS_URL',
    'AIHUB_EMAIL_SEND_RATE_LIMIT',
    'AIHUB_EMAIL_SEND_RATE_DURATION_MS',
    'AIHUB_BREAKER_RECOVERY_REDIS_URL',
    'AIHUB_BREAKER_RECOVERY_PHASES',
    'AIHUB_EMAIL_DAILY_SEND_BUDGET',
    'AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID',
    'AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS',
    'AIHUB_SANDBOX_WRITING_PRACTICE_URL',
    'AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE',
    'AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN',
    'DOWNSTREAM_AI_WRITING_URL',
    'DOWNSTREAM_AI_SPEAKING_URL',
    'AIHUB_LEGACY_BACKEND_URL',
  ],
  delivery: [
    'DOWNSTREAM_AI_WRITING_TOKEN',
    'AIHUB_LEGACY_BACKEND_INTERNAL_KEY',
    'DOWNSTREAM_AI_SPEAKING_CLIENT_ID',
    'DOWNSTREAM_AI_SPEAKING_SECRET_KEY',
    'RESEND_API_KEY',
    'RESEND_WEBHOOK_SECRET',
    'RESEND_FROM',
    'CUSTOMER_WEB_BASE_URL',
  ],
  identitySecrets: [
    'AIHUB_USER_ACCESS_JWT_PRIVATE_KEY',
    'AIHUB_USER_ACCESS_JWT_KID',
    'AIHUB_WEB_SESSION_CLIENT_SECRET',
    'EMAIL_OUTBOX_CURRENT_KEY_ID',
    'EMAIL_OUTBOX_KEYS',
    'AIHUB_AUTH_MFA_CURRENT_KEY_ID',
    'AIHUB_AUTH_MFA_KEYS',
  ],
  storage: [
    'SEAWEEDFS_ENDPOINT_URL',
    'SEAWEEDFS_BUCKET',
    'SEAWEEDFS_REGION',
    'SEAWEEDFS_USER_ASSET_BUCKET',
    'SEAWEEDFS_USER_ASSET_STAGING_BUCKET',
    'SEAWEEDFS_AUDIO_ASSET_BUCKET',
    'SEAWEEDFS_CHART_STAGING_BUCKET',
    'SEAWEEDFS_CHART_PUBLIC_BUCKET',
    'SEAWEEDFS_WRITING_EMBED_BUCKET',
    'AIHUB_WRITING_EMBED_BUNDLE_VERSION',
    'AIHUB_CHART_PUBLIC_BASE_URL',
    'SEAWEEDFS_ACCESS_KEY_ID',
    'SEAWEEDFS_SECRET_ACCESS_KEY',
    'AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY',
    'AIHUB_SANDBOX_ASSERTION_KID',
  ],
});

type RuntimeFieldGroup = keyof typeof runtimeFieldGroups;

interface RuntimeLoadContext {
  readonly modeValue: string;
  readonly secretSource: string | undefined;
  readonly connectionFile: string | undefined;
  readonly databaseScope: string;
}

type RuntimeValue = string | number | boolean | undefined;

interface RuntimeLoadStep {
  readonly values: Record<string, RuntimeValue>;
  readonly problems: string[];
}

export function parseIdentityCacheHmacKey(
  value: string | undefined,
): Buffer | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(trimmed)) {
    throw internalError(
      'AIHUB_IDENTITY_CACHE_HMAC_KEY must be 32 random bytes in base64url',
    );
  }
  const decoded = Buffer.from(trimmed, 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== trimmed) {
    throw internalError(
      'AIHUB_IDENTITY_CACHE_HMAC_KEY must be 32 random bytes in base64url',
    );
  }
  return decoded;
}

export interface RuntimeConnectionConfiguration {
  readonly databaseScope: 'production' | 'sandbox';
  readonly admissionConnections?: number | undefined;
  readonly databaseUrl: string | undefined;
  readonly databasePoolerEnabled: boolean;
  readonly poolConnections: {
    readonly runtime: number | undefined;
    readonly 'control-plane': number | undefined;
    readonly 'control-plane-read': number | undefined;
    readonly 'email-daily-budget': number | undefined;
  };
  readonly controlPlaneDatabaseUrl: string | undefined;
  readonly controlPlaneReadDatabaseUrl: string | undefined;
  readonly emailDailyBudgetDatabaseUrl: string | undefined;
  readonly emailWalDatabaseUrl: string | undefined;
  readonly redisUrl: string | undefined;
  readonly identityCacheHmacKey: Buffer | undefined;
  readonly emailSendRateRedisUrl: string | undefined;
  readonly breakerRecoveryRedisUrl: string | undefined;
  readonly aiServiceRecoveryPhases: AiServiceRecoveryPhases | undefined;
  readonly sandboxAssertionPrivateKey: string | undefined;
  readonly sandboxAssertionKeyId: string | undefined;
}

const propertySchema = (field: RuntimeField): TSchema => {
  const bounds = {
    ...(field.minValue === undefined ? {} : { minimum: field.minValue }),
    ...(field.maxValue === undefined ? {} : { maximum: field.maxValue }),
  };
  const defaults =
    field.defaultValue === undefined
      ? bounds
      : { ...bounds, default: field.defaultValue };
  if (field.kind === 'number') {
    return Type.Optional(Type.Number(defaults));
  }
  if (field.kind === 'boolean') {
    return Type.Optional(Type.Boolean(defaults));
  }
  if (field.kind === 'enum') {
    return Type.Optional(
      Type.Union(
        (field.values ?? []).map((value) => Type.Literal(value)),
        defaults,
      ),
    );
  }
  return Type.Optional(
    Type.String(
      field.pattern === undefined
        ? defaults
        : { ...defaults, pattern: field.pattern },
    ),
  );
};

/** TypeBox contract for every environment variable read by Nest. */
export const runtimeEnvironmentSchema = Type.Object(
  Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [
      name,
      propertySchema(field),
    ]),
  ),
  { additionalProperties: false },
);

export const runtimeEnvironmentMetadata = Object.freeze(
  Object.fromEntries(
    (Object.entries(fields) as [string, RuntimeField][]).map(
      ([name, field]) => [
        name,
        Object.freeze({
          type: field.kind,
          defaultValue: field.defaultValue ?? null,
          requiredIn: field.requiredIn ?? [],
          secret: field.secret ?? false,
          requiredWhenSecretSource: field.requiredWhenSecretSource ?? false,
          allowedValues: field.values ?? null,
        }),
      ],
    ),
  ),
);

export class RuntimeConfigurationError extends Error {
  readonly variableNames: readonly string[];

  constructor(variableNames: readonly string[]) {
    const names = [...new Set(variableNames)].sort();
    super(`Runtime configuration is invalid: ${names.join(', ')}`);
    this.name = 'RuntimeConfigurationError';
    this.variableNames = Object.freeze(names);
  }
}

function addArgon2ConcurrencyProblem(
  values: Readonly<Record<string, string | number | boolean | undefined>>,
  problems: string[],
): void {
  if (
    typeof values['AIHUB_AUTH_ARGON2_MAX_CONCURRENCY'] === 'number' &&
    typeof values['UV_THREADPOOL_SIZE'] === 'number' &&
    values['AIHUB_AUTH_ARGON2_MAX_CONCURRENCY'] >= values['UV_THREADPOOL_SIZE']
  ) {
    problems.push('AIHUB_AUTH_ARGON2_MAX_CONCURRENCY');
  }
}

function createRuntimeLoadContext(
  raw: Readonly<Record<string, string | undefined>>,
): RuntimeLoadContext {
  return {
    modeValue: nonEmpty(raw['NODE_ENV']) ?? 'production',
    secretSource: nonEmpty(raw['AIHUB_RUNTIME_SECRET_SOURCE']),
    connectionFile: nonEmpty(raw['AIHUB_RUNTIME_SECRETS_FILE']),
    databaseScope:
      nonEmpty(raw['AIHUB_RUNTIME_DATABASE_SCOPE']) ?? 'production',
  };
}

function loadRuntimeFieldGroup(
  raw: Readonly<Record<string, string | undefined>>,
  context: RuntimeLoadContext,
  group: RuntimeFieldGroup,
): RuntimeLoadStep {
  const values: Record<string, RuntimeValue> = {};
  const problems: string[] = [];

  for (const name of runtimeFieldGroups[group]) {
    const field: RuntimeField = fields[name];
    const rawValue =
      field.allowEmpty === true ? raw[name] : nonEmpty(raw[name]);
    let value: RuntimeValue = rawValue;

    if (rawValue === undefined || rawValue === '') {
      value = field.defaultValue;
    } else if (field.kind === 'number') {
      value = Number(rawValue);
      if (
        !(field.fractional === true
          ? Number.isFinite(value)
          : Number.isSafeInteger(value)) ||
        value < (field.minValue ?? 1) ||
        (field.maxValue !== undefined && value > field.maxValue)
      ) {
        problems.push(name);
        value = undefined;
      }
    } else if (field.kind === 'boolean') {
      if (rawValue === 'true') value = true;
      else if (rawValue === 'false') value = false;
      else {
        problems.push(name);
        value = undefined;
      }
    }

    const required =
      field.requiredWhenSecretSource === true
        ? context.secretSource === 'env' &&
          (field.requiredIn === undefined ||
            field.requiredIn.includes(context.modeValue as RuntimeMode))
        : field.requiredIn?.includes(context.modeValue as RuntimeMode) === true;
    if (required && (rawValue === undefined || rawValue === '')) {
      problems.push(name);
    }

    if (typeof value === 'string' && value.length > 0) {
      if (field.kind === 'enum' && !(field.values ?? []).includes(value)) {
        problems.push(name);
      }
      if (field.format === 'url' && !validUrl(value, false)) {
        problems.push(name);
      }
      if (field.format === 'uri' && !validUrl(value, true)) {
        problems.push(name);
      }
      if (field.format === 'hostname' && !validHostname(value)) {
        problems.push(name);
      }
      if (field.format === 'ip' && isIP(value) === 0) {
        problems.push(name);
      }
      if (field.format === 'absolute-path' && !isAbsolute(value)) {
        problems.push(name);
      }
    }

    values[name] = value;
  }

  return { values, problems };
}

function loadRuntimeSettings(
  raw: Readonly<Record<string, string | undefined>>,
  context: RuntimeLoadContext,
): RuntimeLoadStep {
  const step = loadRuntimeFieldGroup(raw, context, 'runtime');
  addArgon2ConcurrencyProblem(step.values, step.problems);

  if (!MODES.includes(context.modeValue as RuntimeMode)) {
    step.problems.push('NODE_ENV');
  }
  if (
    context.secretSource !== undefined &&
    context.secretSource !== 'env' &&
    context.secretSource !== 'agent-file'
  ) {
    step.problems.push('AIHUB_RUNTIME_SECRET_SOURCE');
  }
  if (
    context.secretSource === undefined &&
    context.connectionFile === undefined
  ) {
    step.problems.push(
      'AIHUB_RUNTIME_SECRET_SOURCE',
      'AIHUB_RUNTIME_SECRETS_FILE',
    );
  }
  if (
    context.secretSource === 'agent-file' &&
    nonEmpty(raw['AIHUB_RUNTIME_SECRETS_FILE']) === undefined
  ) {
    step.problems.push('AIHUB_RUNTIME_SECRETS_FILE');
  }
  if (
    context.secretSource === 'agent-file' &&
    nonEmpty(raw['AIHUB_AUTH_MFA_SECRETS_FILE']) === undefined
  ) {
    step.problems.push('AIHUB_AUTH_MFA_SECRETS_FILE');
  }
  if (
    context.secretSource === 'env' &&
    context.modeValue !== 'development' &&
    context.modeValue !== 'test'
  ) {
    step.problems.push('AIHUB_RUNTIME_SECRET_SOURCE');
  }
  return step;
}

function loadConnectionSettings(
  raw: Readonly<Record<string, string | undefined>>,
  context: RuntimeLoadContext,
): RuntimeLoadStep {
  const step = loadRuntimeFieldGroup(raw, context, 'connections');
  if (
    raw['AIHUB_DATABASE_POOLER_ENABLED'] === 'true' ||
    nonEmpty(raw['AIHUB_POSTGRES_ADMISSION_CONNECTIONS']) !== undefined
  ) {
    for (const name of [
      'AIHUB_POSTGRES_POOL_MAX_RUNTIME',
      'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE',
      'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ',
      'AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET',
    ] as const) {
      if (step.values[name] === undefined) step.problems.push(name);
    }
  }
  return step;
}

function loadDeliverySettings(
  raw: Readonly<Record<string, string | undefined>>,
  context: RuntimeLoadContext,
): RuntimeLoadStep {
  const step = loadRuntimeFieldGroup(raw, context, 'delivery');

  if (
    isProductionLike(context.modeValue as RuntimeMode) &&
    context.databaseScope !== 'sandbox' &&
    nonEmpty(raw['CUSTOMER_WEB_BASE_URL']) === undefined
  ) {
    step.problems.push('CUSTOMER_WEB_BASE_URL');
  }

  return step;
}

function loadIdentitySecrets(
  raw: Readonly<Record<string, string | undefined>>,
  context: RuntimeLoadContext,
): RuntimeLoadStep {
  return loadRuntimeFieldGroup(raw, context, 'identitySecrets');
}

function loadStorageSettings(
  raw: Readonly<Record<string, string | undefined>>,
  context: RuntimeLoadContext,
): RuntimeLoadStep {
  const step = loadRuntimeFieldGroup(raw, context, 'storage');

  if (
    step.values['SEAWEEDFS_ENDPOINT_URL'] !== undefined &&
    step.values['SEAWEEDFS_ENDPOINT_URL'] !== DEFAULT_SEAWEEDFS_ENDPOINT
  ) {
    step.problems.push('SEAWEEDFS_ENDPOINT_URL');
  }
  if (
    raw['SEAWEEDFS_ACCESS_KEY_ID'] !== undefined &&
    nonEmpty(raw['SEAWEEDFS_ACCESS_KEY_ID']) !== undefined &&
    nonEmpty(raw['SEAWEEDFS_SECRET_ACCESS_KEY']) === undefined
  ) {
    step.problems.push('SEAWEEDFS_SECRET_ACCESS_KEY');
  }
  if (
    raw['SEAWEEDFS_SECRET_ACCESS_KEY'] !== undefined &&
    nonEmpty(raw['SEAWEEDFS_SECRET_ACCESS_KEY']) !== undefined &&
    nonEmpty(raw['SEAWEEDFS_ACCESS_KEY_ID']) === undefined
  ) {
    step.problems.push('SEAWEEDFS_ACCESS_KEY_ID');
  }

  return step;
}

export function loadRuntimeConfiguration(
  raw: Readonly<Record<string, string | undefined>>,
): RuntimeConfiguration {
  const context = createRuntimeLoadContext(raw);
  const steps = [
    loadRuntimeSettings(raw, context),
    loadConnectionSettings(raw, context),
    loadDeliverySettings(raw, context),
    loadIdentitySecrets(raw, context),
    loadStorageSettings(raw, context),
  ];
  const values: Record<string, RuntimeValue> = {};
  for (const step of steps) Object.assign(values, step.values);
  const problems = steps.flatMap((step) => step.problems);

  const validationErrors = [...Value.Errors(runtimeEnvironmentSchema, values)];
  for (const error of validationErrors) {
    const name = error.path.split('/')[1];
    if (name !== undefined) problems.push(name);
  }

  const environment = values as RuntimeEnvironmentConfiguration;
  let identityCacheHmacKey: Buffer | undefined;
  try {
    identityCacheHmacKey = parseIdentityCacheHmacKey(
      environment.AIHUB_IDENTITY_CACHE_HMAC_KEY,
    );
  } catch {
    problems.push('AIHUB_IDENTITY_CACHE_HMAC_KEY');
  }
  const parsedRecoveryPhases = parseAiServiceRecoveryPhases(
    environment.AIHUB_BREAKER_RECOVERY_PHASES,
  );
  if (!parsedRecoveryPhases.ok) {
    problems.push('AIHUB_BREAKER_RECOVERY_PHASES');
  }
  const configuration: RuntimeConfiguration = {
    ...environment,
    identityCacheHmacKey,
    aiServiceRecoveryPhases: parsedRecoveryPhases.ok
      ? parsedRecoveryPhases.phases
      : undefined,
  };
  validateCustomerWebUrl(configuration, problems);
  validateHostBindings(configuration, problems);
  validateTraceEndpoint(configuration, problems);
  validateSentryDsn(configuration, problems);
  validateLegacyContentBackendUrl(configuration, problems);
  validateWritingPracticePreview(configuration, problems);
  validateAiServiceRecoveryRamp(configuration, problems);
  validateSandboxBudget(configuration, problems);
  validateProcessPressure(configuration, problems);
  if (problems.length > 0) throw new RuntimeConfigurationError(problems);
  return Object.freeze(configuration);
}

let singleton: RuntimeConfiguration | undefined;

export function initializeRuntimeConfiguration(
  raw: Readonly<Record<string, string | undefined>> = process.env,
): RuntimeConfiguration {
  singleton ??= loadRuntimeConfiguration(raw);
  return singleton;
}

/**
 * Installs the snapshot loaded from an explicit environment, validated like the
 * process one. Only a test composition root calls it, through
 * `test/support/runtime/test-runtime-configuration.ts` (#1551); boot keeps
 * `initializeRuntimeConfiguration`.
 */
export function replaceRuntimeConfiguration(
  raw: Readonly<Record<string, string | undefined>>,
): RuntimeConfiguration {
  singleton = loadRuntimeConfiguration(raw);
  return singleton;
}

export function getRuntimeConfiguration(): RuntimeConfiguration {
  return initializeRuntimeConfiguration();
}

export function getRuntimeSecretEnvironment(): Readonly<
  Record<string, string | undefined>
> {
  const config = getRuntimeConfiguration();
  return Object.freeze(
    Object.fromEntries(
      (Object.entries(fields) as [string, RuntimeField][])
        .filter(([, field]) => field.secret === true)
        .map(([name]) => [name, config[name as keyof RuntimeConfiguration]]),
    ) as Record<string, string | undefined>,
  );
}

export function getRuntimeConnectionConfiguration(): RuntimeConnectionConfiguration {
  const configuration = getRuntimeConfiguration();
  return Object.freeze({
    databaseScope: configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
    admissionConnections: configuration.AIHUB_POSTGRES_ADMISSION_CONNECTIONS,
    databaseUrl: configuration.DATABASE_URL,
    databasePoolerEnabled: configuration.AIHUB_DATABASE_POOLER_ENABLED,
    poolConnections: {
      runtime: configuration.AIHUB_POSTGRES_POOL_MAX_RUNTIME,
      'control-plane': configuration.AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE,
      'control-plane-read':
        configuration.AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ,
      'email-daily-budget':
        configuration.AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET,
    },
    controlPlaneDatabaseUrl:
      configuration.CONTROL_PLANE_DATABASE_URL ?? configuration.DATABASE_URL,
    controlPlaneReadDatabaseUrl:
      configuration.CONTROL_PLANE_READ_DATABASE_URL ??
      configuration.CONTROL_PLANE_DATABASE_URL ??
      configuration.DATABASE_URL,
    emailDailyBudgetDatabaseUrl:
      configuration.AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL,
    emailWalDatabaseUrl: configuration.AIHUB_EMAIL_WAL_DATABASE_URL,
    redisUrl: configuration.REDIS_URL,
    identityCacheHmacKey: configuration.identityCacheHmacKey,
    emailSendRateRedisUrl: configuration.AIHUB_EMAIL_SEND_RATE_REDIS_URL,
    breakerRecoveryRedisUrl: configuration.AIHUB_BREAKER_RECOVERY_REDIS_URL,
    aiServiceRecoveryPhases: configuration.aiServiceRecoveryPhases,
    sandboxAssertionPrivateKey:
      configuration.AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY,
    sandboxAssertionKeyId: configuration.AIHUB_SANDBOX_ASSERTION_KID,
  });
}

export const appConfig = registerAs('app', (): PublicRuntimeConfiguration => {
  const configuration = getRuntimeConfiguration();
  const publicConfiguration = Object.fromEntries(
    (Object.entries(fields) as [string, RuntimeField][])
      .filter(([, field]) => field.secret !== true)
      .map(([name]) => [
        name,
        configuration[name as keyof RuntimeConfiguration],
      ]),
  );
  return Object.freeze(publicConfiguration) as PublicRuntimeConfiguration;
});

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function validUrl(value: string, allowCredentials: boolean): boolean {
  try {
    const url = new URL(value);
    return (
      url.hostname.length > 0 &&
      (allowCredentials ||
        url.protocol === 'http:' ||
        url.protocol === 'https:') &&
      (allowCredentials || (!url.username && !url.password))
    );
  } catch {
    return false;
  }
}

function validHostname(value: string): boolean {
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i.test(
    value.trim().replace(/\.$/, ''),
  );
}

function validateWritingPracticePreview(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  const organizationField =
    config.AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS === undefined &&
    config.AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID !== undefined
      ? 'AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID'
      : 'AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS';
  const fields = [
    organizationField,
    'AIHUB_SANDBOX_WRITING_PRACTICE_URL',
    'AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE',
  ] as const;
  const useStandardToken =
    config.AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN;
  if (!useStandardToken && fields.every((field) => config[field] === undefined))
    return;

  for (const field of fields) {
    if (
      (field === organizationField && config[field] === undefined) ||
      (useStandardToken &&
        field === 'AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE')
    )
      continue;
    if (
      config.AIHUB_RUNTIME_DATABASE_SCOPE !== 'sandbox' ||
      config[field] === undefined
    ) {
      problems.push(field);
    }
  }

  const previewUrl = config.AIHUB_SANDBOX_WRITING_PRACTICE_URL;
  if (previewUrl === undefined) return;
  const preview = URL.parse(previewUrl);
  const standardOrigin =
    config.DOWNSTREAM_AI_WRITING_URL === undefined
      ? undefined
      : URL.parse(config.DOWNSTREAM_AI_WRITING_URL)?.origin;
  if (
    preview?.protocol !== 'https:' ||
    preview.href !== `${preview.origin}/` ||
    preview.origin === standardOrigin ||
    (useStandardToken &&
      preview.origin !== 'https://dev-api-ielts-writing.aihubproduction.com')
  ) {
    problems.push('AIHUB_SANDBOX_WRITING_PRACTICE_URL');
  }
}

function validateAiServiceRecoveryRamp(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  // A URL without phases is valid and leaves the gate off without connecting.
  // Phases without a URL would enable a gate that can only fail closed.
  if (
    config.aiServiceRecoveryPhases !== undefined &&
    config.AIHUB_BREAKER_RECOVERY_REDIS_URL === undefined
  ) {
    problems.push('AIHUB_BREAKER_RECOVERY_REDIS_URL');
  }
}

function validateCustomerWebUrl(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  const value = config.CUSTOMER_WEB_BASE_URL;
  if (value === undefined) {
    if (
      isProductionLike(config.NODE_ENV) &&
      config.AIHUB_RUNTIME_DATABASE_SCOPE !== 'sandbox'
    ) {
      problems.push('CUSTOMER_WEB_BASE_URL');
    }
    return;
  }
  if (
    parseCustomerWebBaseUrl(value, isProductionLike(config.NODE_ENV)) ===
    undefined
  ) {
    problems.push('CUSTOMER_WEB_BASE_URL');
  }
}

function validateSandboxBudget(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  if (
    config.AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE >=
    config.AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT
  ) {
    problems.push(
      'AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE',
      'AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT',
    );
  }
}

function validateProcessPressure(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  if (
    config.AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS > 0 &&
    config.AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS >=
      config.AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS
  ) {
    problems.push(
      'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS',
      'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS',
    );
  }
  if (
    config.AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO > 0 &&
    config.AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO >=
      config.AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO
  ) {
    problems.push(
      'AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO',
      'AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO',
    );
  }
}

function validateTraceEndpoint(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  const value = config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (
    value !== undefined &&
    value.length > 0 &&
    isProductionLike(config.NODE_ENV) &&
    !value.startsWith('https:')
  ) {
    problems.push('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT');
  }
}

function validateSentryDsn(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  const value = config.SENTRY_DSN;
  if (
    value !== undefined &&
    value.length > 0 &&
    isProductionLike(config.NODE_ENV) &&
    !value.startsWith('https:')
  ) {
    problems.push('SENTRY_DSN');
  }
}

/** Requests to the Legacy Content Backend carry its internal key (#2250). */
function validateLegacyContentBackendUrl(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  if (
    isProductionLike(config.NODE_ENV) &&
    URL.parse(config.AIHUB_LEGACY_BACKEND_URL)?.protocol !== 'https:'
  ) {
    problems.push('AIHUB_LEGACY_BACKEND_URL');
  }
}

function validateHostBindings(
  config: RuntimeConfiguration,
  problems: string[],
): void {
  if (isProductionLike(config.NODE_ENV)) {
    if (config.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox') {
      if (
        config.AIHUB_SANDBOX_HOST === undefined ||
        config.AIHUB_SANDBOX_HOST.trim().length === 0
      ) {
        problems.push('AIHUB_SANDBOX_HOST');
      }
    } else {
      if (
        config.AIHUB_PRODUCTION_HOST === undefined ||
        config.AIHUB_PRODUCTION_HOST.trim().length === 0
      ) {
        problems.push('AIHUB_PRODUCTION_HOST');
      }
    }
  }

  const names = [
    'AIHUB_PRODUCTION_HOST',
    'AIHUB_STAGING_HOST',
    'AIHUB_DEVELOPMENT_HOST',
    'AIHUB_SANDBOX_HOST',
  ] as const;
  const seen = new Set<string>();
  for (const name of names) {
    const value = config[name];
    if (value === undefined) continue;
    const normalized = value.trim().toLowerCase().replace(/\.$/, '');
    if (seen.has(normalized)) problems.push(name);
    seen.add(normalized);
    for (const server of PUBLIC_API_SERVERS) {
      if (
        normalized === server.hostname.toLowerCase() &&
        !(
          (name === 'AIHUB_PRODUCTION_HOST' &&
            server.environment === AIHUB_ENVIRONMENT.production) ||
          (name === 'AIHUB_SANDBOX_HOST' &&
            server.environment === AIHUB_ENVIRONMENT.sandbox)
        )
      ) {
        problems.push(name);
      }
    }
    if (
      config.NODE_ENV !== 'development' &&
      config.NODE_ENV !== 'test' &&
      normalized ===
        (
          {
            AIHUB_PRODUCTION_HOST: 'api.aihub.example.com',
            AIHUB_STAGING_HOST: 'staging-api.aihub.example.com',
            AIHUB_DEVELOPMENT_HOST: 'dev-api.aihub.example.com',
            AIHUB_SANDBOX_HOST: 'sandbox.aihub.example.com',
          } as const
        )[name]
    ) {
      problems.push(name);
    }
  }
  if (
    config.AIHUB_ALLOW_UNAUTHENTICATED_DEV &&
    config.NODE_ENV !== 'development' &&
    config.NODE_ENV !== 'test'
  ) {
    problems.push('AIHUB_ALLOW_UNAUTHENTICATED_DEV');
  }
}

function isProductionLike(mode: RuntimeMode): boolean {
  return mode === 'production' || mode === 'staging';
}
