import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';

import { AppError } from '@/common/errors/app-error';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import type { RequestEnvironmentConfig } from './user-identity/request-environment';

@Injectable()
export class SandboxManagementGuard implements CanActivate {
  constructor(
    @Inject(REQUEST_ENVIRONMENT_CONFIG)
    private readonly configuration: Pick<
      RequestEnvironmentConfig,
      'AIHUB_RUNTIME_DATABASE_SCOPE'
    >,
  ) {}

  canActivate(_context: ExecutionContext): boolean {
    if (this.configuration.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox') {
      throw new AppError({
        code: 'ENVIRONMENT_NOT_ALLOWED',
        message: 'Organization management is not available in this environment',
        retryable: false,
      });
    }
    return true;
  }
}
