import { createTestSigningKey } from '../scripts/checks/jest/test-signing-key.cjs';
import { captureTestRuntimeEnvBaseline } from './support/runtime/test-runtime-configuration';

// Node 22 has no native Symbol.dispose; it polyfills it only in the main
// realm. Inside Jest's vm context the lookup is then undefined, so undici 8's
// addAbortListener returns no remover and fetch cleanup throws
// "removeAbortListener is not a function". Define the same symbols here,
// in the test realm, only when missing.
if (Object.getOwnPropertyDescriptor(Symbol, 'dispose') === undefined) {
  Object.defineProperty(Symbol, 'dispose', {
    value: Symbol.for('nodejs.dispose'),
  });
}
if (Object.getOwnPropertyDescriptor(Symbol, 'asyncDispose') === undefined) {
  Object.defineProperty(Symbol, 'asyncDispose', {
    value: Symbol.for('nodejs.asyncDispose'),
  });
}

process.env['NODE_ENV'] = 'test';
process.env['AIHUB_RUNTIME_SECRET_SOURCE'] = 'env';
process.env['AIHUB_TRUSTED_PROXY_IP'] = '127.0.0.1';
process.env['DOWNSTREAM_AI_SPEAKING_CLIENT_ID'] = 'jest-speaking-client';
process.env['DOWNSTREAM_AI_SPEAKING_SECRET_KEY'] = 'jest-speaking-secret';
process.env['DOWNSTREAM_AI_WRITING_TOKEN'] = 'jest-writing-token';
process.env['RESEND_API_KEY'] = 'jest-resend-api-key';
// The runner supplies one disposable key. Standalone preloads still work.
process.env['AIHUB_USER_ACCESS_JWT_PRIVATE_KEY'] =
  process.env['AIHUB_TEST_USER_ACCESS_JWT_PRIVATE_KEY'] ??
  createTestSigningKey();
process.env['AIHUB_USER_ACCESS_JWT_KID'] = 'jest-user-access-2026';
process.env['AIHUB_WEB_SESSION_CLIENT_SECRET'] =
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env['AIHUB_USER_ACCESS_ISSUER'] = 'https://api.test.aihub.example.com';
process.env['RESEND_FROM'] = 'AIHUB <no-reply@example.com>';
process.env['EMAIL_OUTBOX_CURRENT_KEY_ID'] = 'jest-email-outbox-2026';
process.env['EMAIL_OUTBOX_KEYS'] = JSON.stringify({
  'jest-email-outbox-2026': Buffer.alloc(32, 7).toString('base64'),
});
process.env['AIHUB_AUTH_MFA_CURRENT_KEY_ID'] = 'jest-auth-mfa-2026';
process.env['AIHUB_AUTH_MFA_KEYS'] = JSON.stringify({
  'jest-auth-mfa-2026': Buffer.alloc(32, 8).toString('base64'),
});
// Snapshot the setup environment before any suite can mutate process.env.
captureTestRuntimeEnvBaseline();
