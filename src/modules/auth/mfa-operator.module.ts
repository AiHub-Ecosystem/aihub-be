import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { AuthMfaCipherPort } from './mfa/application/auth-mfa-repository.port';
import type { MfaKeyringRepositoryPort } from './mfa/application/mfa-keyring.port';
import { createAuthMfaCipher } from './mfa/infrastructure/auth-mfa-secret.cipher';
import { PostgresMfaKeyringRepository } from './mfa/infrastructure/postgres-mfa-keyring.repository';

/** The same keyring sources the runtime module binds, read by the CLI. */
interface MfaOperatorCipherOptions {
  readonly source: string | undefined;
  readonly secretsFile: string | undefined;
  readonly values: Readonly<Record<string, string | undefined>>;
}

export function createOperatorMfaCipher(
  options: MfaOperatorCipherOptions,
): AuthMfaCipherPort {
  return createAuthMfaCipher(options);
}

export function createOperatorMfaKeyringRepository(
  client: PrismaClientHolder['prisma'] & {
    readonly close?: () => Promise<void>;
  },
): MfaKeyringRepositoryPort {
  return new PostgresMfaKeyringRepository(client);
}
