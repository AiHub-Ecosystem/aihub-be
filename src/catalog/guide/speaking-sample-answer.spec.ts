import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPEAKING_SAMPLE_ANSWER } from '@/modules/speaking/questions/application/speaking-question-catalog';

const REPO_ROOT = join(__dirname, '../../..');

describe('Speaking sample answer artifacts', () => {
  it('uses one unsigned stable URL with the selected question metadata', () => {
    expect(SPEAKING_SAMPLE_ANSWER).toEqual({
      audioUrl:
        'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
      part: 1,
      questionId: 'p1_do-you-enjoy-living-in-your-city-or-hometown',
      promptText: 'Do you enjoy living in your city or hometown?',
    });
    expect(new URL(SPEAKING_SAMPLE_ANSWER.audioUrl).search).toBe('');
  });

  it('keeps the integration-guide example aligned', () => {
    const guide = readFileSync(
      join(REPO_ROOT, 'docs/integration-guide.md'),
      'utf8',
    );
    expect(guide).toContain(SPEAKING_SAMPLE_ANSWER.audioUrl);
    expect(guide).toContain(SPEAKING_SAMPLE_ANSWER.questionId);
    expect(guide).toContain(SPEAKING_SAMPLE_ANSWER.promptText);
  });
});
