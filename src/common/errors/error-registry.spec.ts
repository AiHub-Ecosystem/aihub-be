import { ERROR_CODES, type ErrorCode } from './error-code';
import {
  ERROR_STATUS_BY_CODE,
  type HttpStatus,
  httpStatusForErrorCode,
} from './error-registry';

const EXPECTED_STATUSES = {
  INVALID_REQUEST: 400,
  PAYLOAD_TOO_LARGE: 413,
  AUDIO_UNREADABLE: 422,
  NOT_FOUND: 404,
  API_VERSION_RETIRED: 410,
  UNAUTHORIZED: 401,
  USER_IDENTITY_REQUIRED: 401,
  INVALID_USER_IDENTITY: 401,
  IDENTITY_PROVIDER_UNAVAILABLE: 503,
  IDENTITY_JWKS_URL_UNSAFE: 400,
  IDENTITY_JWKS_SOURCE_UNAVAILABLE: 503,
  IDENTITY_JWKS_INVALID: 400,
  IDENTITY_CONFIG_CACHE_UNAVAILABLE: 503,
  FORBIDDEN: 403,
  ENVIRONMENT_NOT_ALLOWED: 403,
  PRODUCTION_ACCESS_REQUIRED: 403,
  IDEMPOTENCY_CONFLICT: 409,
  END_USER_ERASURE_IN_PROGRESS: 409,
  RATE_LIMITED: 429,
  DATABASE_UNAVAILABLE: 503,
  AUTH_IDENTITY_UNAVAILABLE: 409,
  AUTH_ARGON2_CAPACITY: 503,
  EMAIL_DELIVERY_BACKLOGGED: 503,
  AUTH_VERIFICATION_TOKEN_INVALID: 400,
  AUTH_VERIFICATION_PASSWORD_INVALID: 400,
  AUTH_CREDENTIALS_INVALID: 401,
  AUTH_ACCOUNT_CLOSURE_SOLE_OWNER: 409,
  AUTH_REFRESH_TOKEN_INVALID: 401,
  AUTH_PASSWORD_RESET_TOKEN_INVALID: 400,
  AUTH_USER_ACCESS_TOKEN_REQUIRED: 401,
  AUTH_USER_ACCESS_TOKEN_INVALID: 401,
  AUTH_WEB_SESSION_INVALID: 401,
  AUTH_WEB_SESSION_UNAVAILABLE: 503,
  AUTH_MFA_ALREADY_ENABLED: 409,
  AUTH_MFA_UNAVAILABLE: 503,
  AUTH_RECOVERY_CODES_STALE: 409,
  ORGANIZATION_MEMBER_EXISTS: 409,
  ORGANIZATION_OWNER_REQUIRED: 409,
  ORGANIZATION_IDENTITY_ISSUER_CONFLICT: 409,
  ORGANIZATION_INVITE_TOKEN_INVALID: 400,
  PRECONDITION_FAILED: 412,
  ORGANIZATION_CREATION_LIMIT_REACHED: 409,
  REDIS_UNAVAILABLE: 503,
  RETRY_BUDGET_UNAVAILABLE: 503,
  AVATAR_CHANGED: 409,
  AVATAR_STORAGE_UNAVAILABLE: 503,
  SPEAKING_AUDIO_STORAGE_UNAVAILABLE: 503,
  WRITING_CHART_STORAGE_UNAVAILABLE: 503,
  CONCURRENCY_LIMIT: 429,
  SERVICE_OVERLOADED: 503,
  QUOTA_EXCEEDED: 429,
  AI_SERVICE_THROTTLED: 503,
  AI_SERVICE_TIMEOUT: 504,
  AI_SERVICE_UNAVAILABLE: 503,
  AI_SERVICE_CONTRACT_VIOLATION: 502,
  AI_SERVICE_ERROR: 502,
  INTERNAL_ERROR: 500,
  WRITING_SESSION_CONFLICT: 409,
  WRITING_SESSION_RESTART_REQUIRED: 409,
} as const satisfies Record<ErrorCode, HttpStatus>;

describe('error registry', () => {
  it('maps every public error code to its canonical HTTP status', () => {
    expect(Object.keys(ERROR_STATUS_BY_CODE).sort()).toEqual(
      [...ERROR_CODES].sort(),
    );

    for (const code of ERROR_CODES) {
      expect(httpStatusForErrorCode(code)).toBe(EXPECTED_STATUSES[code]);
    }
  });

  it('fails clearly for an unknown runtime code', () => {
    expect(() => httpStatusForErrorCode('UNKNOWN_CODE')).toThrow(
      'Unknown ErrorCode: UNKNOWN_CODE',
    );
  });

  // These are all real Object.prototype members, not registered ErrorCodes. A
  // plain `registry[code]` lookup would resolve them and return a function
  // where an HTTP status belongs, so the guard has to be own-key only.
  it.each([
    'constructor',
    'toString',
    '__proto__',
    'valueOf',
    'hasOwnProperty',
  ])(
    'refuses the inherited member %s instead of resolving it as a status',
    (code) => {
      expect(() => httpStatusForErrorCode(code)).toThrow(
        `Unknown ErrorCode: ${code}`,
      );
    },
  );
});
