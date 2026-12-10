import {
  rejectedCount,
  setup,
} from '../../../../../test/support/speaking/speaking-audio-upload.service.spec-support';
import {
  SPEAKING_AUDIO_ORG_OPEN_INTENT_MAX,
  SPEAKING_AUDIO_ORG_STORED_BYTES_MAX,
} from './speaking-audio-org-ceiling.policy';

describe('SpeakingAudioUploadService Organization ceilings (#374)', () => {
  const request = (h: ReturnType<typeof setup>, byteSize = 1_024) =>
    h.service.requestUpload({
      context: h.context,
      contentType: 'audio/wav',
      byteSize,
    });

  it('refuses a new intent once the Organization holds the maximum open ones', async () => {
    const h = setup();
    h.repository.holding = {
      openIntents: SPEAKING_AUDIO_ORG_OPEN_INTENT_MAX,
      issuedInWindow: 0,
      storedBytes: 0,
    };

    await expect(request(h)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
    });
    expect(h.repository.intent).toBeUndefined();
  });

  it('refuses an intent that would exceed the Organization storage ceiling', async () => {
    const h = setup();
    h.repository.holding = {
      openIntents: 0,
      issuedInWindow: 0,
      storedBytes: SPEAKING_AUDIO_ORG_STORED_BYTES_MAX - 10,
    };

    await expect(request(h, 1_024)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      retryable: false,
    });
    expect(h.repository.intent).toBeUndefined();
  });

  it('accepts an intent that fits exactly within the storage ceiling', async () => {
    const h = setup();
    h.repository.holding = {
      openIntents: 0,
      issuedInWindow: 0,
      storedBytes: SPEAKING_AUDIO_ORG_STORED_BYTES_MAX - 1_024,
    };

    await expect(request(h)).resolves.toMatchObject({ byteSize: 1_024 });
    expect(h.repository.intent).toBeDefined();
  });

  it('counts the refusal on the rejected metric', async () => {
    const h = setup();
    h.repository.holding = {
      openIntents: SPEAKING_AUDIO_ORG_OPEN_INTENT_MAX,
      issuedInWindow: 0,
      storedBytes: 0,
    };
    const before = await rejectedCount();

    await expect(request(h)).rejects.toMatchObject({ code: 'RATE_LIMITED' });

    await expect(rejectedCount()).resolves.toBe(before + 1);
  });
});
