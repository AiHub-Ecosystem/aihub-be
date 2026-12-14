import type { StoredMeteringEvidence } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';

export function storedMeteringEvidenceFixture(
  overrides: Partial<StoredMeteringEvidence> = {},
): StoredMeteringEvidence {
  return {
    requestId: 'req_510',
    organizationId: 'org_acme',
    apiKeyId: 'ak_backend',
    actorId: 'student_123',
    operation: 'writing.v2.task1.grade',
    environment: 'production',
    outcome: 'success',
    httpStatus: 200,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    models: [{ provider: 'provider-y', name: 'model-x' }],
    downstreamMs: 80,
    aiProcessingMs: 70,
    totalMs: 100,
    occurredAt: '2026-12-14T10:00:00.000Z',
    billingBasis: 'response',
    modelCalled: true,
    billableRequests: 1,
    ...overrides,
  };
}
