import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import {
  parseProgressInsightsResponse,
  writingProgressInsightsAdapter,
} from './progress-insights.adapter';
import { writingV3Task1GradeAdapter } from './v3/writing-v3-grade.adapters';
import { providerOrganizationId } from './v3/writing-v3-organization-id';

function loadCapture(name: string): Record<string, unknown> {
  const file = JSON.parse(
    readFileSync(
      resolve(process.cwd(), `test/fixtures/ai-writing/${name}`),
      'utf8',
    ),
  ) as { response: { body: Record<string, unknown> } };
  return structuredClone(file.response.body);
}

// Synthetic: covers what progress_200_with_weaknesses.capture.json does not
// show (an open weakness_id, priority P2) and the refusals below.
function syntheticWeakness() {
  return {
    weakness_id: 'synthetic_custom_weakness_code',
    title: 'Subject-verb agreement errors',
    criterion: 'GRA',
    lifecycle: 'RECURRING',
    academic_priority: 'P2',
    rank: 1,
    occurrence_count: 3,
    window_size: 2,
    frequency: 1.5,
    consecutive_absent_count: 0,
    evidence: [
      {
        type: 'FREQUENCY',
        text: 'Occurred in 3 recent essays.',
        source_essay_ids: ['essay-1', 'essay-2'],
      },
      {
        type: 'IMPACT',
        text: 'Limits grammatical accuracy band.',
        source_essay_ids: ['essay-2'],
      },
    ],
  };
}

const context = createRequestContext({
  requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
  receivedAt: new Date('2027-01-02T00:00:00.000Z'),
  deadlineMs: 85_000,
  organizationId: 'org_progress',
  apiKeyId: 'ak-progress',
  userId: 'learner_progress',
  identityMode: 'signed_assertion',
  scopes: ['writing.progress'],
});

describe('writingProgressInsightsAdapter', () => {
  it('builds a GET request with query params, the three identity headers, and the same UUIDv5 Organization ID as grading', () => {
    const gradingRequest = writingV3Task1GradeAdapter.buildRequest(
      {
        question: 'q',
        chart_type: 'Bar Chart',
        essay: 'e',
        image_url: 'https://s3.example.com/c.png',
      },
      context,
    );

    const withTask = writingProgressInsightsAdapter.buildRequest(
      { task_type: 'task_2', limit: 15 },
      context,
    );
    expect(withTask).toEqual({
      method: 'GET',
      path: '/progress-insights?task_type=task_2&limit=15',
      headers: {
        'x-aihub-organization-id': providerOrganizationId('org_progress'),
        'x-aihub-user-id': 'learner_progress',
        'x-aihub-user-identity-mode': 'signed_assertion',
      },
    });
    expect(withTask.headers?.['x-aihub-organization-id']).toBe(
      gradingRequest.headers?.['x-aihub-organization-id'],
    );
    expect(JSON.stringify(withTask)).not.toContain('org_progress');

    const withoutTask = writingProgressInsightsAdapter.buildRequest(
      { limit: 20 },
      context,
    );
    expect(withoutTask.path).toBe('/progress-insights?limit=20');
  });

  it('maps the with-history capture, normalizes task_type, and drops provider-only fields', () => {
    const body = loadCapture('progress_200_with_history.capture.json');
    const parsed = writingProgressInsightsAdapter.parseResponse({
      status: 200,
      headers: {},
      body,
    });

    expect('status' in parsed).toBe(false);
    if ('status' in parsed) throw new Error('expected with-history response');
    expect(parsed.current_essay.task_type).toBe('task_2');
    expect(parsed.analysis_scope.total_graded_essays).toBe(1);
    expect(parsed.historical_comparison).toHaveLength(4);
    expect(parsed.timeline).toHaveLength(1);
    expect(parsed.trend_details).toHaveLength(5);
    expect(parsed.weaknesses).toEqual([]);
    expect(parsed.progress_summary.insights).toHaveLength(3);

    const serialized = JSON.stringify(parsed);
    for (const hidden of [
      '"success"',
      '"message"',
      '"usage"',
      '"cost"',
      '"metrics"',
    ]) {
      expect(serialized).not.toContain(hidden);
    }

    const task1Body = loadCapture('progress_200_with_history.capture.json');
    const task1Data = task1Body['data'] as {
      current_essay: { task_type: string };
    };
    task1Data.current_essay.task_type = 'Task 1';
    const parsedTask1 = parseProgressInsightsResponse(task1Body);
    expect('status' in parsedTask1).toBe(false);
    if ('status' in parsedTask1)
      throw new Error('expected with-history response');
    expect(parsedTask1.current_essay.task_type).toBe('task_1');
  });

  it.each([
    'progress_200_no_data.capture.json',
    'progress_200_cross_org_no_data.capture.json',
  ])(
    'maps %s to the NO_DATA public shape without provider-only fields',
    (name) => {
      const body = loadCapture(name);
      const parsed = writingProgressInsightsAdapter.parseResponse({
        status: 200,
        headers: {},
        body,
      });

      expect('status' in parsed).toBe(true);
      if (!('status' in parsed)) throw new Error('expected NO_DATA response');
      expect(parsed).toMatchObject({
        status: 'NO_DATA',
        task_type: 'task_2',
        total_graded_essays: 0,
        current_essay: null,
        score_summary: null,
        historical_comparison: [],
        timeline: [],
        trend_details: [],
        weaknesses: [],
      });
      const serialized = JSON.stringify(parsed);
      for (const hidden of [
        '"success"',
        '"message"',
        '"usage"',
        '"cost"',
        '"metrics"',
      ]) {
        expect(serialized).not.toContain(hidden);
      }
    },
  );

  it('maps every weakness of the Production capture unchanged', () => {
    const body = loadCapture('progress_200_with_weaknesses.capture.json');
    const captured = (body['data'] as { weaknesses: unknown[] }).weaknesses;

    const parsed = parseProgressInsightsResponse(body);
    if ('status' in parsed) throw new Error('expected with-history response');
    expect(parsed.weaknesses).toHaveLength(8);
    expect(parsed.weaknesses).toEqual(captured);
    expect(parsed.weaknesses[0]).toMatchObject({
      weakness_id: 'GRA07',
      lifecycle: 'IMPROVING',
      academic_priority: 'P3',
      occurrence_count: 9,
      frequency: 3,
    });
    expect(new Set(parsed.weaknesses.map((entry) => entry.lifecycle))).toEqual(
      new Set(['IMPROVING', 'RESOLVED', 'RECURRING']),
    );
  });

  it('accepts a synthetic weakness entry with both evidence types and frequency > 1', () => {
    const body = loadCapture('progress_200_with_history.capture.json');
    const data = body['data'] as Record<string, unknown>;
    data['weaknesses'] = [syntheticWeakness()];

    const parsed = parseProgressInsightsResponse(body);
    if ('status' in parsed) throw new Error('expected with-history response');
    expect(parsed.weaknesses).toEqual([syntheticWeakness()]);
  });

  it('strips control characters and drops unknown extra fields at every level', () => {
    const body = loadCapture('progress_200_with_history.capture.json');
    body['extra_root'] = 'secret';
    const data = body['data'] as Record<string, unknown>;
    data['extra_data'] = { nested: 'hidden' };
    const current = data['current_essay'] as Record<string, unknown>;
    current['extra_essay'] = 'hidden';
    current['question'] = 'Question\u0000\u200b text';
    data['weaknesses'] = [
      {
        ...syntheticWeakness(),
        extra_weakness: 'drop-me',
        evidence: [
          {
            type: 'FREQUENCY',
            text: 'Clean\u0007 text',
            source_essay_ids: ['e1'],
            extra_evidence: 'drop-me',
          },
        ],
      },
    ];

    const parsed = parseProgressInsightsResponse(body);
    if ('status' in parsed) throw new Error('expected with-history response');
    expect(parsed.current_essay.question).toBe('Question text');
    expect(parsed.weaknesses[0]?.evidence[0]?.text).toBe('Clean text');
    const serialized = JSON.stringify(parsed);
    for (const dropped of [
      'extra_root',
      'extra_data',
      'extra_essay',
      'extra_weakness',
      'extra_evidence',
    ]) {
      expect(serialized).not.toContain(dropped);
    }
  });

  it.each([
    [
      'missing known field',
      (data: Record<string, unknown>) => {
        delete data['score_summary'];
      },
    ],
    [
      'invalid task_type label',
      (data: Record<string, unknown>) => {
        (data['current_essay'] as Record<string, unknown>)['task_type'] =
          'Task 3';
      },
    ],
    [
      'invalid weakness lifecycle enum',
      (data: Record<string, unknown>) => {
        data['weaknesses'] = [{ ...syntheticWeakness(), lifecycle: 'UNKNOWN' }];
      },
    ],
    [
      'OVERALL criterion on a weakness entry',
      (data: Record<string, unknown>) => {
        data['weaknesses'] = [{ ...syntheticWeakness(), criterion: 'OVERALL' }];
      },
    ],
    [
      'invalid weakness evidence type enum',
      (data: Record<string, unknown>) => {
        data['weaknesses'] = [
          {
            ...syntheticWeakness(),
            evidence: [{ type: 'GUESS', text: 'bad', source_essay_ids: [] }],
          },
        ];
      },
    ],
    [
      'generated text longer than 4,000 units',
      (data: Record<string, unknown>) => {
        (data['progress_summary'] as Record<string, unknown>)['headline'] =
          'a'.repeat(4_001);
      },
    ],
    [
      'current_essay.question longer than 20,000 units',
      (data: Record<string, unknown>) => {
        (data['current_essay'] as Record<string, unknown>)['question'] =
          'q'.repeat(20_001);
      },
    ],
    [
      'timeline longer than 50 entries',
      (data: Record<string, unknown>) => {
        const entry = (data['timeline'] as unknown[])[0];
        data['timeline'] = Array.from({ length: 51 }, () => entry);
      },
    ],
    [
      'weaknesses longer than 50 entries',
      (data: Record<string, unknown>) => {
        data['weaknesses'] = Array.from({ length: 51 }, () =>
          syntheticWeakness(),
        );
      },
    ],
    [
      'weakness evidence longer than 10 entries',
      (data: Record<string, unknown>) => {
        const evidenceItem = syntheticWeakness().evidence[0];
        data['weaknesses'] = [
          {
            ...syntheticWeakness(),
            evidence: Array.from({ length: 11 }, () => evidenceItem),
          },
        ];
      },
    ],
    [
      'insights longer than 20 entries',
      (data: Record<string, unknown>) => {
        const summary = data['progress_summary'] as { insights: unknown[] };
        const insight = summary.insights[0];
        summary.insights = Array.from({ length: 21 }, () => insight);
      },
    ],
  ])('rejects %s as AI_SERVICE_CONTRACT_VIOLATION', (_label, mutate) => {
    const body = loadCapture('progress_200_with_history.capture.json');
    mutate(body['data'] as Record<string, unknown>);

    let thrown: unknown;
    try {
      parseProgressInsightsResponse(body);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppError);
    expect(thrown).toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });
  });

  it('reuses Writing v3 error mapping and leaves 503 to the default error status', () => {
    expect(
      writingProgressInsightsAdapter.parseError?.(504, undefined)?.code,
    ).toBe('AI_SERVICE_TIMEOUT');
    expect(
      writingProgressInsightsAdapter.parseError?.(503, {
        success: false,
        status_code: 503,
        error_code: 'service_unavailable',
        message: 'db down',
      }),
    ).toBeUndefined();
  });
});
