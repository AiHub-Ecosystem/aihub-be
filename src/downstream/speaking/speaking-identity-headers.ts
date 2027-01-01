import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { RequestContext } from '@/common/request-context/request-context';
import type { DownstreamIdentityHeaders } from '@/downstream/downstream.types';
import { requiredDownstreamIdentityHeaders } from '@/downstream/identity-headers';
import { uuidV5 } from '@/downstream/uuid-v5';

/**
 * AI Speaking runs one environment, and AIHUB Sandbox and Production both call
 * it. The same Organization and End-User pair would therefore share stored
 * results, aggregation, history and erasure across the two. Sandbox sends a
 * UUIDv5 of the Organization ID in this namespace instead (ADR-0140 decision
 * 2). Never change the namespace: Speaking keys stored results by the value it
 * receives, so a new one makes every Sandbox result unreadable.
 */
export const SPEAKING_SANDBOX_ORGANIZATION_NAMESPACE =
  'dda3af16-34a6-4550-803d-a1c5b963707c';

export function speakingSandboxOrganizationId(organizationId: string): string {
  return uuidV5(organizationId, SPEAKING_SANDBOX_ORGANIZATION_NAMESPACE);
}

export function speakingIdentityHeaders(
  context: RequestContext,
): DownstreamIdentityHeaders {
  const headers = requiredDownstreamIdentityHeaders(context);
  if (context.environment !== AIHUB_ENVIRONMENT.sandbox) return headers;
  return {
    ...headers,
    'x-aihub-organization-id': speakingSandboxOrganizationId(
      headers['x-aihub-organization-id'],
    ),
  };
}
