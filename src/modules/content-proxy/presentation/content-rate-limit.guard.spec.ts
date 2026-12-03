import type { ExecutionContext } from '@nestjs/common';

import type {
  ContentRateLimitDecision,
  ContentRateLimiterPort,
} from '@/modules/content-proxy/application/content-rate-limiter.port';
import { ContentRateLimitGuard } from './content-rate-limit.guard';

describe('ContentRateLimitGuard', () => {
  it('uses the authenticated Organization as the shared rate-limit key', async () => {
    const consumed: string[] = [];
    const guard = new ContentRateLimitGuard({
      async consume(organizationId) {
        consumed.push(organizationId);
        return { allowed: true };
      },
    });
    const context = requestContext({ organizationId: 'org_acme' });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(consumed).toEqual(['org_acme']);
  });

  it('preserves the rate-limit refusal and retry delay', async () => {
    const denied: ContentRateLimitDecision = {
      allowed: false,
      retryAfterMs: 24_500,
    };
    const limiter: ContentRateLimiterPort = {
      async consume() {
        return denied;
      },
    };
    const guard = new ContentRateLimitGuard(limiter);

    await expect(
      guard.canActivate(requestContext({ organizationId: 'org_acme' })),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 24_500,
    });
  });

  function requestContext(auth: { organizationId: string }): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => ({ aihubAuth: auth }),
      }),
    } as unknown as ExecutionContext;
  }
});
