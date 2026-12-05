import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import {
  AUTH_MFA_CIPHER,
  type AuthMfaCipherPort,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';

/**
 * One start-up line naming the current key and the keys this instance holds,
 * so the runbook can confirm every tier before the current ID is switched.
 * It never refuses to boot: a missing key affects only the factors that
 * reference it (ADR-0233).
 */
@Injectable()
export class MfaKeyringStartupLogger implements OnModuleInit {
  constructor(
    @Inject(AUTH_MFA_CIPHER)
    private readonly cipher: AuthMfaCipherPort,
    private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.logger.logger.child({}, { level: 'info' }).info(
      {
        event: 'mfa_keyring_loaded',
        current_key_id: this.cipher.currentKeyId,
        loaded_key_ids: [...this.cipher.keyIds],
      },
      'mfa_keyring_loaded',
    );
  }
}
