import {
  TASK1_GRADE_BODY,
  TASK2_GRADE_BODY,
  assertEnvelope,
  assertStatus,
} from './postman-scenarios';

/**
 * The Public API /v2 Writing requests. Written by hand like the Speaking
 * walkthrough: the sample bodies are the same ones the /v1 requests use, so the
 * only difference a reader sees is the route and the response. The routes are in
 * the OpenAPI document; the spec checks that a /v2 folder names every one.
 */
export const WRITING_V2_FOLDER_NAME = 'Public API /v2 (Writing)';

const HEADERS = [
  { key: 'Content-Type', value: 'application/json' },
  { key: 'X-User-Identity', value: '{{declaredUserId}}' },
  { key: 'Idempotency-Key', value: '{{$guid}}' },
];

/** The request and test-script shell every hand-written v2 Writing scenario uses. */
function writeRequest(
  name: string,
  description: string,
  path: string,
  body: Record<string, unknown>,
  exec: readonly string[],
): Record<string, unknown> {
  return {
    name,
    request: {
      method: 'POST',
      header: HEADERS,
      body: {
        mode: 'raw',
        raw: JSON.stringify(body, null, 2),
        options: { raw: { language: 'json' } },
      },
      url: `{{baseUrl}}${path}`,
      description,
    },
    event: [
      {
        listen: 'test',
        script: {
          type: 'text/javascript',
          exec: [...exec],
        },
      },
    ],
  };
}

function gradeRequest(
  name: string,
  description: string,
  path: string,
  body: Record<string, unknown>,
  operation: string,
): Record<string, unknown> {
  return writeRequest(name, description, path, body, [
    assertStatus(200),
    ...assertEnvelope(operation),
    "pm.test('response has the /v2 shape', function () {",
    '  const data = pm.response.json().data;',
    '  pm.expect(data.criteria).to.have.length(4);',
    '  pm.expect(data.overall_assessment.progress).to.have.property("status");',
    '  pm.expect(data).to.have.property("data_micro");',
    '});',
  ]);
}

function exerciseRequest(
  name: string,
  description: string,
  path: string,
  body: Record<string, unknown>,
  operation: string,
  assertion: string,
): Record<string, unknown> {
  return writeRequest(name, description, path, body, [
    assertStatus(200),
    ...assertEnvelope(operation),
    ...assertion.split('\n'),
  ]);
}

const MICRO_EXERCISE_BODY = {
  topic: 'education',
  writing_task: 2,
  criterion: 'grammatical_range_accuracy',
  error_code: 'GRA01',
  prompt: 'Use the target form.',
  question_type: 'grammar',
  comments: [
    { quote: 'She go to school.', explanation: 'Use third-person agreement.' },
  ],
  exercise_type: 'short_writing',
};

const LONG_WRITING_EXERCISE_BODY = {
  topic: 'education',
  writing_task: 2,
  errors: [
    {
      criterion: 'grammatical_range_accuracy',
      error_code: 'GRA01',
      prompt: 'Use the target form.',
      question_type: 'grammar',
      comments: [
        {
          quote: 'She go to school.',
          explanation: 'Use third-person agreement.',
        },
      ],
    },
    {
      criterion: 'coherence_cohesion',
      error_code: 'CC01',
      prompt: 'Connect related ideas.',
      question_type: 'cohesion',
      comments: [
        { quote: 'Also,', explanation: 'Link the clauses more clearly.' },
      ],
    },
  ],
};

const MICRO_EXERCISE_GRADE_BODY = {
  exercise_type: 'short_writing',
  instruction: 'Write one sentence.',
  question_no: 1,
  question_text: 'Use a conjunction.',
  question_image: null,
  hint: [],
  sample_answer: 'I stayed home because it rained.',
  ai_grading_rubric: 'Uses a correct conjunction.',
  note: null,
  user_answer: 'I stayed home because it rained.',
};

export function writingV2Folder(): Record<string, unknown> {
  return {
    name: WRITING_V2_FOLDER_NAME,
    description:
      'Writing grading uses the v3 pipeline; exercises use the AI Writing exercise endpoints. Set `apiKey` with `writing.grade` for grading or `writing.exercise` for exercise routes, and set `baseUrl`. Grading calls can take up to 120 seconds: raise the request timeout in Postman to at least 160 seconds (Settings, General, Request timeout). An essay of more than 1,000 words is refused with `400 INVALID_REQUEST`. Task 1 takes its `image_url` from the compatible `/v2/ielts/writing/task1/chart-uploads` routes.',
    item: [
      {
        name: 'Open a retained Writing exercise in an embed session',
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
            { key: 'X-User-Identity', value: '{{declaredUserId}}' },
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              { exercise_id: 'REPLACE_WITH_RETAINED_EXERCISE_ID' },
              null,
              2,
            ),
            options: { raw: { language: 'json' } },
          },
          url: '{{baseUrl}}/v2/ielts/writing/embed-sessions',
          description:
            'Sandbox-only initial rollout. Open an objective retained Writing exercise owned by this End-User. Embed sessions are disabled by default per tier; an off tier returns 403. Repeating the call returns the same exercise ID with a fresh iframe URL. Do not save the URL or token in collection variables.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                assertStatus(201),
                "pm.test('response contains a short-lived iframe URL', function () {",
                '  const data = pm.response.json().data;',
                "  pm.expect(data.iframe_url).to.include('/embed/writing-micro/v1/');",
                "  pm.expect(data.exercise_id).to.be.a('string');",
                "  pm.expect(data.expires_at).to.be.a('string');",
                '});',
              ],
            },
          },
        ],
      },
      gradeRequest(
        '1. Grade a Task 1 essay',
        'Grades a Task 1 essay against a chart. `chart_type` is case-sensitive; `image_url` is an HTTPS link to the chart image. Uses a declared user id from `declaredUserId`, which works for an Organization without an active identity configuration.',
        '/v2/ielts/writing/task1/grade',
        TASK1_GRADE_BODY,
        'writing.v2.task1.grade',
      ),
      gradeRequest(
        '2. Grade a Task 2 essay',
        'Grades a Task 2 essay. Repeating the call with the same `Idempotency-Key` and body returns the stored result without a new charge.',
        '/v2/ielts/writing/task2/grade',
        TASK2_GRADE_BODY,
        'writing.v2.task2.grade',
      ),
      exerciseRequest(
        '3. Create a micro exercise',
        'Creates one exercise from a selected Task 2 error. `exercise_type` may be omitted or null to let the provider choose a compatible type. The returned `meta.type` identifies the exercise.',
        '/v2/ielts/writing/micro-exercises',
        MICRO_EXERCISE_BODY,
        'writing.v2.micro-exercises.create',
        `pm.test('response contains a nonempty exercise', function () {
  const data = pm.response.json().data;
  pm.expect(data.exercise.length).to.be.above(0);
  pm.expect(data.meta.number_of_questions).to.equal(data.exercise.length);
});`,
      ),
      exerciseRequest(
        'Create a retained standalone micro exercise',
        'Creates and stores the explicitly selected micro exercise so it can be reopened, graded, and submitted to attempt history.',
        '/v2/ielts/writing/micro-exercises/retained',
        MICRO_EXERCISE_BODY,
        'writing.v2.standalone-micro-exercises.create',
        `pm.test('response includes a retained exercise id', function () {
  const data = pm.response.json().data;
  pm.expect(data.meta.type).to.equal('short_writing');
  pm.expect(data.meta.exercise_id).to.match(/^[0-9a-f-]{36}$/i);
  pm.expect(data).not.to.have.property('planned_types');
});`,
      ),
      exerciseRequest(
        '4. Create a long-writing exercise',
        'Creates a long-writing exercise from two to four selected Task 2 errors. Each error includes its criterion, code, prompt, question type, and comments.',
        '/v2/ielts/writing/long-writing-exercises',
        LONG_WRITING_EXERCISE_BODY,
        'writing.v2.long-writing-exercises.create',
        `pm.test('response is a long-writing exercise', function () {
  const data = pm.response.json().data;
  pm.expect(data.meta.type).to.equal('long_writing');
  pm.expect(data.meta.number_of_questions).to.equal(data.exercise.length);
});`,
      ),
      exerciseRequest(
        '5. Grade a writing exercise',
        'Grades one short-writing answer. The result is a practice score from 1 to 10, not an IELTS band score.',
        '/v2/ielts/writing/micro-exercises/grade',
        MICRO_EXERCISE_GRADE_BODY,
        'writing.v2.micro-exercises.grade',
        `pm.test('response contains a practice score', function () {
  const data = pm.response.json().data;
  pm.expect(data.score).to.be.within(1, 10);
  pm.expect(data.comment).to.be.a('string');
});`,
      ),
      exerciseRequest(
        'Create a practice-session exercise',
        'Creates the first exercise in a new practice session. Replace the generated path UUID with a retained UUID to continue a session or retry it. Reuse the request body and Idempotency-Key when retrying.',
        '/v2/ielts/writing/practice-sessions/{{$guid}}/micro-exercises',
        {
          exercise_index: 1,
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        },
        'writing.v2.practice-sessions.micro-exercises.create',
        `pm.test('response includes the planned exercise type', function () {
  const data = pm.response.json().data;
  pm.expect(data.planned_types[0]).to.equal(data.meta.type);
});`,
      ),
      {
        name: 'Submit a practice-session attempt',
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
            { key: 'X-User-Identity', value: '{{declaredUserId}}' },
            { key: 'Idempotency-Key', value: '{{$guid}}' },
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                answers: { '1': 'increases' },
                reported_score: { correct_count: 1, total: 10 },
                duration_ms: 42000,
              },
              null,
              2,
            ),
            options: { raw: { language: 'json' } },
          },
          url: '{{baseUrl}}/v2/ielts/writing/practice-exercises/{{$guid}}/attempts',
          description:
            'Submits one immutable gap-filling attempt against a retained exercise. Every answer must use the exercise type\'s shape: a string for gap_filling and choose_from_list, option letters such as ["B", "D"] for multiple choice and reorder, and { start, end } spans for annotation. The server returns the verified score beside the reported one; repeating the same Idempotency-Key and body replays the original attempt.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                assertStatus(200),
                "pm.test('response carries the verified score', function () {",
                '  const data = pm.response.json().data;',
                "  pm.expect(data.verified_score).to.have.property('correct_count');",
                "  pm.expect(data.status).to.eql('verified');",
                '});',
              ],
            },
          },
        ],
      },
      {
        name: 'Grade a stored practice question',
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
            { key: 'X-User-Identity', value: '{{declaredUserId}}' },
            { key: 'Idempotency-Key', value: '{{$guid}}' },
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                question_no: 1,
                user_answer:
                  'Forests play a vital role in protecting biodiversity.',
              },
              null,
              2,
            ),
            options: { raw: { language: 'json' } },
          },
          url: '{{baseUrl}}/v2/ielts/writing/practice-exercises/{{$guid}}/grades',
          description:
            'Grades one short-writing question using only the retained instruction, question, hint, sample answer and rubric. The response is an immutable AIHUB grade with a practice score from 1 to 10.',
        },
        event: [
          {
            listen: 'test',
            script: {
              exec: [
                "pm.test('response contains an immutable grade', function () {",
                '  const data = pm.response.json().data;',
                "  pm.expect(data.grade_id).to.be.a('string');",
                '  pm.expect(data.score).to.be.within(1, 10);',
                '  pm.expect(data.answer_sha256).to.match(/^[0-9a-f]{64}$/);',
                '});',
              ],
              type: 'text/javascript',
            },
          },
        ],
      },
      {
        name: 'Read a retained practice-session exercise',
        request: {
          method: 'GET',
          header: [
            { key: 'Accept', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
            { key: 'X-User-Identity', value: '{{declaredUserId}}' },
          ],
          url: '{{baseUrl}}/v2/ielts/writing/practice-exercises/{{$guid}}',
          description:
            'Reads the retained exercise snapshot by the `data.meta.exercise_id` returned when it was created. Only the same Organization, Environment and End-User ID can read it.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                assertStatus(200),
                "pm.test('response is the retained exercise', function () {",
                '  const data = pm.response.json().data;',
                "  pm.expect(data.meta.exercise_id).to.be.a('string');",
                '  pm.expect(data.exercise.length).to.be.above(0);',
                '});',
              ],
            },
          },
        ],
      },
      {
        name: 'Read a retained standalone micro exercise',
        request: {
          method: 'GET',
          header: [
            { key: 'Accept', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
            { key: 'X-User-Identity', value: '{{declaredUserId}}' },
          ],
          url: '{{baseUrl}}/v2/ielts/writing/micro-exercises/{{$guid}}',
          description:
            'Reads a retained standalone micro snapshot by its AIHUB exercise_id. Only the same Organization, Environment and End-User ID can read it; the response has no planned_types.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                assertStatus(200),
                "pm.test('response is a standalone micro exercise', function () {",
                '  const data = pm.response.json().data;',
                "  pm.expect(data.meta.exercise_id).to.be.a('string');",
                '  pm.expect(data.exercise.length).to.be.above(0);',
                "  pm.expect(data).not.to.have.property('planned_types');",
                '});',
              ],
            },
          },
        ],
      },
      {
        name: '4. List Writing Task 1 templates',
        request: {
          method: 'GET',
          header: [{ key: 'Accept', value: 'application/json' }],
          url: '{{baseUrl}}/v2/ielts/writing/task1/templates',
          description:
            'Returns one uniformly random Task 1 writing template, or an empty array if none exist. next_cursor is always null; limit and cursor are accepted and ignored.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [assertStatus(200)],
            },
          },
        ],
      },
      {
        name: '5. List Writing Task 2 templates',
        request: {
          method: 'GET',
          header: [{ key: 'Accept', value: 'application/json' }],
          url: '{{baseUrl}}/v2/ielts/writing/task2/templates',
          description:
            'Returns one uniformly random Task 2 writing template, or an empty array if none exist. next_cursor is always null; limit and cursor are accepted and ignored.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [assertStatus(200)],
            },
          },
        ],
      },
      {
        name: '6. Get Writing progress insights',
        request: {
          method: 'GET',
          header: [
            { key: 'Accept', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
            { key: 'X-User-Identity', value: '{{declaredUserId}}' },
          ],
          url: '{{baseUrl}}/v2/ielts/writing/progress-insights?limit=20',
          description:
            'Reads the End-User graded essay history and asks the AI Writing model to summarize progress. Requires `writing.progress` scope and `X-User-Identity`. Each successful call is billed as one unit, including `NO_DATA`. Call from your server, keep the result, and disable automatic HTTP client repeats. `HEAD` returns `404`.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                assertStatus(200),
                ...assertEnvelope('writing.v2.progress-insights.get'),
              ],
            },
          },
        ],
      },
    ],
  };
}
