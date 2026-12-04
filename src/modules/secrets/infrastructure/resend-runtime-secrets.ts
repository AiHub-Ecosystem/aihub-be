import {
  type FailWith,
  asDocument,
  assertOnlyFields,
  requiredDocumentString,
} from '@/common/security/secret-document';
import type { ResendRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

export function readResendSecrets(
  value: unknown,
  fail: FailWith,
): ResendRuntimeSecrets {
  const record = asDocument(value, 'Resend runtime secret bundle', fail);
  assertOnlyFields(
    record,
    ['api_key', 'webhook_secret'],
    'Resend runtime secret bundle',
    fail,
  );
  return {
    apiKey: requiredDocumentString(
      record,
      'api_key',
      'required runtime secret is missing: Resend API key',
      fail,
    ),
    ...(record['webhook_secret'] === undefined
      ? {}
      : {
          webhookSecret: requiredDocumentString(
            record,
            'webhook_secret',
            'required runtime secret is missing: Resend webhook secret',
            fail,
          ),
        }),
  };
}
