import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { parseSpeakingV2PartResult } from '@/downstream/speaking/speaking-v2-part-response.adapter';
import { isApprovedSpeakingAudioUrl } from '@/modules/speaking/grading/application/speaking-audio-url.policy';

import { APPROVED_SPEAKING_AUDIO_URL } from './support/capacity-benchmark-utils.mjs';
import { partGradingResponse } from './support/part-grading-response.mjs';

// The stages still complete when the gateway refuses every request of a route,
// so the harness's own payloads are held to the gateway's rules here.
describe('capacity benchmark Speaking payloads', () => {
  const fixture = (name: string) =>
    readFileSync(
      resolve(__dirname, '../../../test/fixtures/ai-speaking', name),
      'utf8',
    );

  it('sends an audio URL the gateway approves for any Organization', () => {
    expect(
      isApprovedSpeakingAudioUrl(APPROVED_SPEAKING_AUDIO_URL, {
        organizationId: 'org_benchmark',
        audioAssetBucket: undefined,
        sampleBucket: 'unused',
      }),
    ).toEqual({ approved: true });
  });

  it('answers a Part grading with a result the gateway accepts', () => {
    const response = partGradingResponse(
      fixture('grading-v2-part-post.200.json'),
      fixture('grading-v2-error-priority.provider-sample.json'),
      '{"part_result_id":"prt-victim-1-2","part":1}',
    );
    const result = parseSpeakingV2PartResult(JSON.parse(response));

    expect(result.meta.part_result_id).toBe('prt-victim-1-2');
  });
});
