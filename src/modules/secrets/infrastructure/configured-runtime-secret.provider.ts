import { readUtf8File } from '@/common/security/secret-document';

import type {
  RuntimeSecretProvider,
  RuntimeSecretSnapshot,
} from '@/modules/secrets/application/runtime-secret-provider.port';

import { loadFromAgentFile } from './configured-runtime-secret-agent-file';
import { loadFromEnvironment } from './configured-runtime-secret-env';
import {
  HEADER_CREDENTIAL_PATTERN,
  type ReadFile,
  type RuntimeSecretProviderOptions,
  type RuntimeSecretSource,
  configurationError,
  hasValue,
} from './configured-runtime-secret-shared';

export { RuntimeSecretConfigurationError } from './configured-runtime-secret-shared';

export type { RuntimeSecretProviderOptions };

export function createRuntimeSecretProvider(
  options: RuntimeSecretProviderOptions,
): RuntimeSecretProvider {
  return new ConfiguredRuntimeSecretProvider(options);
}

export class ConfiguredRuntimeSecretProvider implements RuntimeSecretProvider {
  private readonly snapshot: RuntimeSecretSnapshot;

  constructor(options: RuntimeSecretProviderOptions) {
    const source = resolveSource(options);
    const snapshot =
      source === 'env'
        ? loadFromEnvironment(options)
        : loadFromAgentFile(options);
    const path = options.writingPracticePreviewTokenFile;
    this.snapshot =
      path === undefined
        ? snapshot
        : Object.freeze({
            ...snapshot,
            writingPracticePreviewToken: readWritingPracticePreviewToken(
              path,
              options.readFile ?? readUtf8File,
              snapshot.aiWriting.token,
            ),
          });
  }

  getSnapshot(): RuntimeSecretSnapshot {
    return this.snapshot;
  }
}

function readWritingPracticePreviewToken(
  path: string,
  read: ReadFile,
  standardToken: string | undefined,
): string {
  let token: string;
  try {
    token = read(path).trim();
  } catch {
    throw configurationError(
      'Writing practice preview credential file is unreadable',
    );
  }
  if (
    token === standardToken?.trim() ||
    !HEADER_CREDENTIAL_PATTERN.test(token)
  ) {
    throw configurationError('Writing practice preview credential is invalid');
  }
  return token;
}

function resolveSource(
  options: RuntimeSecretProviderOptions,
): RuntimeSecretSource {
  const explicitSource = options.source?.trim();
  if (explicitSource === 'env' || explicitSource === 'agent-file') {
    if (
      explicitSource === 'env' &&
      options.nodeEnv !== 'development' &&
      options.nodeEnv !== 'test'
    ) {
      throw configurationError(
        'environment source is allowed only for local development and tests',
      );
    }
    return explicitSource;
  }

  if (explicitSource !== undefined && explicitSource.length > 0) {
    throw configurationError('AIHUB_RUNTIME_SECRET_SOURCE is invalid');
  }

  if (hasValue(options.secretsFile)) {
    return 'agent-file';
  }

  throw configurationError(
    'AIHUB_RUNTIME_SECRET_SOURCE or AIHUB_RUNTIME_SECRETS_FILE is required',
  );
}
