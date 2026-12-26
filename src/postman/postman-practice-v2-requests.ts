import { assertStatus } from './postman-scenarios';

export const PRACTICE_V2_FOLDER_NAME = 'Public API /v2 (Practice content)';

export function practiceV2Folder(): Record<string, unknown> {
  return {
    name: PRACTICE_V2_FOLDER_NAME,
    description:
      'Listening and Reading full-test lists (one random test per call) and details, authenticated with an Organization API key (ADR-0220, ADR-0284). Run each list before its detail request to capture the test id.',
    item: [
      {
        name: '1. List Listening tests',
        request: {
          method: 'GET',
          header: [
            { key: 'Accept', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
          ],
          url: '{{baseUrl}}/v2/ielts/listening/tests',
          description:
            'Returns one uniformly random full Listening practice test, or an empty array if none exist. next_cursor is always null; limit and cursor are accepted and ignored.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                assertStatus(200),
                'const first = pm.response.json().data.tests[0];',
                "if (first) pm.collectionVariables.set('v2ListeningTestId', first.id);",
              ],
            },
          },
        ],
      },
      {
        name: '2. List Reading tests',
        request: {
          method: 'GET',
          header: [
            { key: 'Accept', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
          ],
          url: '{{baseUrl}}/v2/ielts/reading/tests',
          description:
            'Returns one uniformly random full Reading practice test, or an empty array if none exist. next_cursor is always null; limit and cursor are accepted and ignored.',
        },
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                assertStatus(200),
                'const first = pm.response.json().data.tests[0];',
                "if (first) pm.collectionVariables.set('v2ReadingTestId', first.id);",
              ],
            },
          },
        ],
      },
      {
        name: '3. Get Listening test detail',
        request: {
          method: 'GET',
          header: [
            { key: 'Accept', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
          ],
          url: '{{baseUrl}}/v2/ielts/listening/tests/{{v2ListeningTestId}}',
          description:
            'Opens the full Listening test returned by step 1, with its audio array and question groups. Sanitize instruction and content HTML before rendering; gaps use {{q_N}} placeholders.',
        },
        event: [
          {
            listen: 'test',
            script: { type: 'text/javascript', exec: [assertStatus(200)] },
          },
        ],
      },
      {
        name: '4. Get Reading test detail',
        request: {
          method: 'GET',
          header: [
            { key: 'Accept', value: 'application/json' },
            { key: 'X-API-Key', value: '{{apiKey}}' },
          ],
          url: '{{baseUrl}}/v2/ielts/reading/tests/{{v2ReadingTestId}}',
          description:
            'Opens the full Reading test returned by step 2, with stored passages embedded where available. Sanitize question-group and passage HTML before rendering; content gaps use {{q_N}} placeholders.',
        },
        event: [
          {
            listen: 'test',
            script: { type: 'text/javascript', exec: [assertStatus(200)] },
          },
        ],
      },
    ],
  };
}
