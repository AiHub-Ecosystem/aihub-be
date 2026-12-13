import { type DynamicModule, Logger, Module, type Type } from '@nestjs/common';

import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import {
  RUNTIME_SECRET_PROVIDER,
  type RuntimeSecretProvider,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import { CloseOwnAccount } from './accounts/application/close-own-account';
import {
  CLOSE_OWN_ACCOUNT,
  CLOSE_OWN_ACCOUNT_STORE,
  type CloseOwnAccountStore,
} from './accounts/application/close-own-account.port';
import { USER_ACCOUNT_REPOSITORY } from './accounts/application/user-account.port';
import { AccountClosureController } from './accounts/presentation/account-closure.controller';
import { AuthRuntimeModule } from './auth-runtime.module';
import {
  EMAIL_OUTBOX,
  type EmailOutboxPort,
} from './email-delivery/application/ports/email-outbox.port';
import { PASSWORD_HASHER } from './local-credentials/application/password-hasher.port';
import { AUTH_MFA_SERVICE } from './mfa/application/auth-mfa-repository.port';
import { AUTH_RATE_LIMITER } from './rate-limit/application/auth-rate-limiter.port';
import { AUTH_CLOCK } from './shared/application/auth-clock';
import type { ReleaseClosingAccountMemberships } from './shared/application/user-account-closure.port';
import {
  type AccountOrganizationErasure,
  ERASE_USER_ACCOUNT,
  type EraseAccountAvatar,
} from './shared/application/user-account-erasure.port';
import type { AuthTransactionClient } from './shared/infrastructure/persistence/auth-prisma';
import { PostgresUserAccountClosureRepository } from './shared/infrastructure/persistence/postgres-user-account-closure.repository';
import { createUserAccountErasure } from './user-account-erasure-operator.module';

type ClosureServicePorts = ConstructorParameters<
  typeof CloseOwnAccount
> extends [...infer Ports, unknown]
  ? Ports
  : never;

interface AccountClosureBindings {
  readonly memberships: ReleaseClosingAccountMemberships<AuthTransactionClient>;
  readonly organizations: AccountOrganizationErasure<AuthTransactionClient>;
  readonly avatarModule: Type;
  readonly avatarErasure: Type<{ erase: EraseAccountAvatar }>;
}

@Module({
  imports: [AuthRuntimeModule, PersistenceModule, SecretsModule],
  controllers: [AccountClosureController],
  providers: [
    {
      provide: CLOSE_OWN_ACCOUNT,
      inject: [
        USER_ACCOUNT_REPOSITORY,
        PASSWORD_HASHER,
        AUTH_MFA_SERVICE,
        AUTH_RATE_LIMITER,
        CLOSE_OWN_ACCOUNT_STORE,
        ERASE_USER_ACCOUNT,
        AUTH_CLOCK,
      ],
      useFactory: (...ports: ClosureServicePorts): CloseOwnAccount => {
        const logger = new Logger(AccountClosureModule.name);
        return new CloseOwnAccount(...ports, (userId, requestId, result) => {
          const progress = typeof result === 'string' ? undefined : result;
          logger.warn({
            event: 'account_erasure_incomplete',
            user_account_id: userId,
            request_id: requestId,
            outcome:
              typeof result === 'string'
                ? result
                : (result?.kind ?? 'unavailable'),
            ...(progress?.kind === 'incomplete'
              ? { stores: progress.stores }
              : {}),
          });
        });
      },
    },
  ],
})
export class AccountClosureModule {
  static register(bindings: AccountClosureBindings): DynamicModule {
    return {
      module: AccountClosureModule,
      imports: [bindings.avatarModule],
      providers: [
        {
          provide: CLOSE_OWN_ACCOUNT_STORE,
          inject: [RUNTIME_PRISMA_CLIENT, EMAIL_OUTBOX],
          useFactory: (
            runtime: PrismaClientHolder,
            outbox: EmailOutboxPort,
          ): CloseOwnAccountStore => {
            const closure = new PostgresUserAccountClosureRepository(
              runtime.prisma,
              bindings.memberships,
            );
            return {
              hasLiveSession: async (session, now) =>
                closure.hasLiveSession(session, now),
              close: async (input) => closure.closeOwnAccount(input, outbox),
            };
          },
        },
        {
          provide: ERASE_USER_ACCOUNT,
          inject: [
            RUNTIME_PRISMA_CLIENT,
            RUNTIME_SECRET_PROVIDER,
            bindings.avatarErasure,
          ],
          useFactory: (
            runtime: PrismaClientHolder,
            secrets: RuntimeSecretProvider,
            avatar: { erase: EraseAccountAvatar },
          ) =>
            createUserAccountErasure(
              runtime.prisma,
              () => secrets.getSnapshot().emailOutbox,
              bindings.organizations,
              async (userId) => avatar.erase(userId),
            ),
        },
      ],
    };
  }
}
