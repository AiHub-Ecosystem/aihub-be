import { deriveEmbedSessionUuid } from './writing-embed-session-uuid';

describe('deriveEmbedSessionUuid', () => {
  const baseInput = {
    environment: 'sandbox',
    organizationId: 'org_acme',
    endUserId: 'user_acme',
    idempotencyKey: 'key_123',
    topic: 'Climate change',
    writingTask: 2 as const,
    criterion: 'task_response',
    errorCode: 'TR01',
  };

  it('derives the same UUID for the same key and body', () => {
    const first = deriveEmbedSessionUuid(baseInput);
    const second = deriveEmbedSessionUuid(baseInput);
    expect(first).toBe(second);
  });

  it('derives a different UUID when the idempotency key changes', () => {
    const first = deriveEmbedSessionUuid(baseInput);
    const second = deriveEmbedSessionUuid({
      ...baseInput,
      idempotencyKey: 'key_456',
    });
    expect(first).not.toBe(second);
  });

  it('derives a different UUID when the owner changes', () => {
    const first = deriveEmbedSessionUuid(baseInput);
    const second = deriveEmbedSessionUuid({
      ...baseInput,
      organizationId: 'org_other',
    });
    expect(first).not.toBe(second);
  });

  it('derives a different UUID when the end user changes', () => {
    const first = deriveEmbedSessionUuid(baseInput);
    const second = deriveEmbedSessionUuid({
      ...baseInput,
      endUserId: 'user_other',
    });
    expect(first).not.toBe(second);
  });

  it('derives a different UUID when the body changes', () => {
    const first = deriveEmbedSessionUuid(baseInput);
    const second = deriveEmbedSessionUuid({
      ...baseInput,
      topic: 'Pollution',
    });
    expect(first).not.toBe(second);
  });

  it('derives a different UUID when the reference changes', () => {
    const withReference = deriveEmbedSessionUuid({
      ...baseInput,
      reference: {
        prompt: 'Describe the chart.',
        questionType: 'description',
        comments: [
          { quote: 'The chart shows.', explanation: 'It describes a trend.' },
        ],
      },
    });
    const withoutReference = deriveEmbedSessionUuid(baseInput);
    expect(withReference).not.toBe(withoutReference);
  });

  it('formats the UUID as 8-4-4-4-12 hex digits', () => {
    const uuid = deriveEmbedSessionUuid(baseInput);
    expect(uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });
});
