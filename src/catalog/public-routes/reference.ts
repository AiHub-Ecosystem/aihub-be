import type { OpenApiParameterMetadata } from '@/catalog/operations/openapi-operation-metadata';
import {
  ListeningTestResponseSchema,
  ReadingTestResponseSchema,
} from '@/contracts/practice/v2/test-detail';
import {
  ListeningTestsResponseSchema,
  ReadingTestsResponseSchema,
} from '@/contracts/practice/v2/tests';
import {
  SpeakingQuestionsQuerySchema,
  SpeakingQuestionsResponseSchema,
} from '@/contracts/speaking/questions';
import { SpeakingLibraryResponseSchema } from '@/contracts/speaking/v2/library';
import {
  WritingTask1TemplatesResponseSchema,
  WritingTask2TemplatesResponseSchema,
} from '@/contracts/writing/v2/templates';

/** Accepted-and-ignored query parameters for /v2 Practice Content list routes (ADR-0284). */
const PRACTICE_CONTENT_QUERY_PARAMETERS: readonly OpenApiParameterMetadata[] = [
  {
    name: 'limit',
    in: 'query',
    required: false,
    description:
      'Accepted and ignored; each call returns one uniformly random item. Must be a positive decimal integer when sent.',
    schema: { type: 'integer', minimum: 1 },
  },
  {
    name: 'cursor',
    in: 'query',
    required: false,
    description:
      'Accepted and ignored; each call returns one uniformly random item and next_cursor is always null. Must be non-empty when sent.',
    schema: { type: 'string', minLength: 1 },
  },
];

const PRACTICE_TEST_DETAIL_PARAMETERS: readonly OpenApiParameterMetadata[] = [
  {
    name: 'id',
    in: 'path',
    required: true,
    description:
      'Full-test id from the list: decimal 1..2147483647, without a sign or leading zeros.',
    schema: { type: 'integer', minimum: 1, maximum: 2147483647 },
  },
];

export const REFERENCE_PUBLIC_ROUTES = {
  'speaking.questions': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'List Speaking questions',
      includeCorrelationId: false,
      parameters: [
        {
          name: 'part',
          in: 'query',
          required: false,
          description: 'Filter by Speaking part; omit to list all parts.',
          schema: SpeakingQuestionsQuerySchema.properties.part,
        },
      ],
      successDescription: 'Speaking questions and signed audio URLs',
    },
    method: 'GET',
    path: '/v1/ielts/speaking/questions',
    callerAuth: 'none',
    organizationResolution: 'none',
    successStatus: 200,
    publishedIdentityScope: null,
    idempotency: 'none',
    requestSchema: null,
    responseSchema: SpeakingQuestionsResponseSchema,
    errorStatuses: [400, 500, 503],
  },
  'writing.v2.task1.templates': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'Get a random Writing Task 1 template',
      includeCorrelationId: false,
      parameters: PRACTICE_CONTENT_QUERY_PARAMETERS,
      successDescription:
        'One uniformly random Writing Task 1 template, or an empty array if the upstream bank is empty. next_cursor is always null; limit and cursor are accepted and ignored.',
    },
    method: 'GET',
    path: '/v2/ielts/writing/task1/templates',
    callerAuth: 'api-key',
    organizationResolution: 'caller',
    requiredScope: 'practice.read',
    acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: WritingTask1TemplatesResponseSchema,
    errorStatuses: [400, 401, 403, 429, 500, 502, 503, 504],
  },
  'writing.v2.task2.templates': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'Get a random Writing Task 2 template',
      includeCorrelationId: false,
      parameters: PRACTICE_CONTENT_QUERY_PARAMETERS,
      successDescription:
        'One uniformly random Writing Task 2 template, or an empty array if the upstream bank is empty. next_cursor is always null; limit and cursor are accepted and ignored.',
    },
    method: 'GET',
    path: '/v2/ielts/writing/task2/templates',
    callerAuth: 'api-key',
    organizationResolution: 'caller',
    requiredScope: 'practice.read',
    acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: WritingTask2TemplatesResponseSchema,
    errorStatuses: [400, 401, 403, 429, 500, 502, 503, 504],
  },
  'speaking.v2.library': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'Get a random Speaking library topic',
      includeCorrelationId: false,
      parameters: PRACTICE_CONTENT_QUERY_PARAMETERS,
      successDescription:
        'One uniformly random Speaking library topic, or an empty array if the upstream bank is empty. next_cursor is always null; limit and cursor are accepted and ignored.',
    },
    method: 'GET',
    path: '/v2/ielts/speaking/library',
    callerAuth: 'api-key',
    organizationResolution: 'caller',
    requiredScope: 'practice.read',
    acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: SpeakingLibraryResponseSchema,
    errorStatuses: [400, 401, 403, 429, 500, 502, 503, 504],
  },
  'listening.v2.tests': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'Get a random Listening test',
      includeCorrelationId: false,
      parameters: PRACTICE_CONTENT_QUERY_PARAMETERS,
      successDescription:
        'One uniformly random full Listening test, or an empty array if the upstream bank is empty. next_cursor is always null; limit and cursor are accepted and ignored.',
    },
    method: 'GET',
    path: '/v2/ielts/listening/tests',
    callerAuth: 'api-key',
    organizationResolution: 'caller',
    requiredScope: 'practice.read',
    acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: ListeningTestsResponseSchema,
    errorStatuses: [400, 401, 403, 429, 500, 502, 503, 504],
  },
  'reading.v2.tests': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'Get a random Reading test',
      includeCorrelationId: false,
      parameters: PRACTICE_CONTENT_QUERY_PARAMETERS,
      successDescription:
        'One uniformly random full Reading test, or an empty array if the upstream bank is empty. next_cursor is always null; limit and cursor are accepted and ignored.',
    },
    method: 'GET',
    path: '/v2/ielts/reading/tests',
    callerAuth: 'api-key',
    organizationResolution: 'caller',
    requiredScope: 'practice.read',
    acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: ReadingTestsResponseSchema,
    errorStatuses: [400, 401, 403, 429, 500, 502, 503, 504],
  },
  'listening.v2.tests.get': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'Get a full Listening test',
      includeCorrelationId: false,
      parameters: PRACTICE_TEST_DETAIL_PARAMETERS,
      successDescription:
        'Listening test with question groups and audio. Media URLs are served directly by the upstream; AIHUB does not proxy media.',
    },
    method: 'GET',
    path: '/v2/ielts/listening/tests/:id',
    callerAuth: 'api-key',
    organizationResolution: 'caller',
    requiredScope: 'practice.read',
    acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: ListeningTestResponseSchema,
    errorStatuses: [400, 401, 403, 404, 429, 500, 502, 503, 504],
  },
  'reading.v2.tests.get': {
    cacheControl: {
      value: 'no-store',
      description: 'This response must not be cached.',
    },
    openApi: {
      summary: 'Get a full Reading test',
      includeCorrelationId: false,
      parameters: PRACTICE_TEST_DETAIL_PARAMETERS,
      successDescription:
        'Reading test with question groups and stored passages embedded per part. A part without a stored passage omits passage.',
    },
    method: 'GET',
    path: '/v2/ielts/reading/tests/:id',
    callerAuth: 'api-key',
    organizationResolution: 'caller',
    requiredScope: 'practice.read',
    acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: ReadingTestResponseSchema,
    errorStatuses: [400, 401, 403, 404, 429, 500, 502, 503, 504],
  },
} as const;
