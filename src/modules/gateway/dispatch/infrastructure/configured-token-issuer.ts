import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import type { RequestContext } from '@/common/request-context/request-context';
import type { InternalTokenIssuerPort } from '@/modules/gateway/dispatch/application/internal-token-issuer.port';

/**
 * Static credential for the Sandbox Writing Dev preview. Production AI Writing
 * takes no bearer credential from AIHUB (ADR-0289); an AIHUB-signed
 * short-lived JWT (ADR-0005) would replace this behind the same port.
 */
export class ConfiguredTokenIssuer implements InternalTokenIssuerPort {
  constructor(private readonly token: string) {}

  async mint(
    _context: RequestContext,
    _operation: OperationId,
  ): Promise<string> {
    if (this.token.trim().length === 0) {
      throw new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Downstream authentication is not configured',
        retryable: false,
      });
    }

    return this.token;
  }
}
