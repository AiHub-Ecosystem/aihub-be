import {
  CreateWritingChartUploadRequestSchema,
  WritingChartAssetResponseSchema,
  WritingChartUploadGrantResponseSchema,
} from '@/contracts/writing/chart-upload';
import {
  PracticeAttemptResponseEnvelopeSchema,
  PracticeExerciseResponseEnvelopeSchema,
  SubmitPracticeAttemptRequestSchema,
} from '@/contracts/writing/v2/exercises';
import { PracticeAttemptListResponseEnvelopeSchema } from '@/contracts/writing/v2/practice-attempt-history';
import { StandaloneMicroExerciseResponseEnvelopeSchema } from '@/contracts/writing/v2/standalone-micro-exercise';
import {
  CreateWritingEmbedSessionRequestSchema,
  WritingEmbedSessionResponseEnvelopeSchema,
} from '@/contracts/writing/v2/writing-embed-session';

export const WRITING_EMBED_SESSION_PUBLIC_ROUTES = {
  'writing.embedSessions.create': {
    cacheControl: {
      value: 'no-store',
      description: 'The response contains a short-lived bearer token.',
    },
    openApi: {
      summary: 'Open a Writing exercise in an embed session',
      description:
        'Requires an API key with `writing.exercise` and a registered parent origin. An environment where embed sessions are off returns `403 FORBIDDEN`. Accepts either an owned retained `exercise_id` or new-exercise inputs (`topic`, `writing_task`, `criterion`, `error_code`, and optional `reference`), never both. `Idempotency-Key` is required for the new-exercise form and ignored for the `exercise_id` form; repeating the same call returns the same `exercise_id` with a new iframe URL and token without spending additional quota, including after the previous token expired. `reference.image_url` must use the AIHUB chart host (`https://s3.wispace.app`). Supports objective, `short_writing`, and `long_writing` exercises.',
      successDescription:
        'A short-lived iframe URL, retained exercise ID, and fixed expiration time.',
    },
    method: 'POST',
    path: '/v2/ielts/writing/embed-sessions',
    callerAuth: 'api-key',
    requiredScope: 'writing.exercise',
    organizationResolution: 'caller',
    successStatus: 201,
    publishedIdentityScope: 'user',
    idempotency: 'optional',
    requestSchema: CreateWritingEmbedSessionRequestSchema,
    responseSchema: WritingEmbedSessionResponseEnvelopeSchema,
    errorStatuses: [400, 401, 403, 404, 409, 429, 500, 502, 503, 504],
    timeoutMs: 45_000,
  },
} as const;

export const WRITING_PUBLIC_ROUTES = {
  'writing.chartUploads.create': {
    cacheControl: {
      value: 'no-store',
      description: 'Upload URLs and chart metadata must not be cached.',
    },
    openApi: {
      summary: 'Create a Writing Task 1 chart upload intent',
      description: [
        'Requires an API key with `writing.grade` or `writing.exercise`. Reuse the same End-User ID when completing the upload and grading, including when AIHUB assigns the ID. The intent is bound to the Organization, End User, and API-key environment.',
        'Upload directly to the returned URL as `multipart/form-data`, including every returned `fields` entry and the file under `file`. The signed policy limits the stored file to the declared byte size. Staging remains private. The policy expires after five minutes; the intent expires after one hour and can be refreshed without extending that deadline. Limits are five intents and five published charts per Organization in a rolling hour.',
      ].join('\n\n'),
      successDescription:
        'A five-minute signed POST policy and form fields for private staging storage, limited to the declared byte size.',
    },
    method: 'POST',
    path: '/v1/ielts/writing/task1/chart-uploads',
    callerAuth: 'api-key',
    requiredScope: 'writing.grade',
    acceptedScopes: ['writing.exercise'],
    organizationResolution: 'caller',
    successStatus: 201,
    publishedIdentityScope: 'user',
    idempotency: 'none',
    requestSchema: CreateWritingChartUploadRequestSchema,
    responseSchema: WritingChartUploadGrantResponseSchema,
    errorStatuses: [400, 401, 403, 413, 429, 500, 503],
  },
  'writing.chartUploads.refresh': {
    cacheControl: {
      value: 'no-store',
      description: 'Upload URLs and chart metadata must not be cached.',
    },
    openApi: {
      summary: 'Refresh a Writing Task 1 chart upload URL',
      description:
        'Requires an API key with `writing.grade` or `writing.exercise`. Refreshes the signed URL for the same private staging object without extending the intent deadline.',
      parameters: [
        {
          name: 'asset_id',
          in: 'path',
          required: true,
          description:
            'The chart asset ID returned when the upload intent was created.',
          schema: {
            type: 'string',
            pattern: '^chart_[0-9A-HJKMNP-TV-Z]{26}$',
          },
        },
      ],
      successDescription:
        'A five-minute signed POST policy and form fields for private staging storage, limited to the declared byte size.',
    },
    method: 'POST',
    path: '/v1/ielts/writing/task1/chart-uploads/:assetId/refresh',
    callerAuth: 'api-key',
    requiredScope: 'writing.grade',
    acceptedScopes: ['writing.exercise'],
    organizationResolution: 'caller',
    successStatus: 200,
    publishedIdentityScope: 'user',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: WritingChartUploadGrantResponseSchema,
    errorStatuses: [400, 401, 403, 404, 429, 500, 503],
  },
  'writing.chartUploads.complete': {
    cacheControl: {
      value: 'no-store',
      description: 'Upload URLs and chart metadata must not be cached.',
    },
    openApi: {
      summary: 'Verify and publish a Writing Task 1 chart',
      description: [
        'Requires an API key with `writing.grade` or `writing.exercise`.',
        'Downloads the complete staged object (up to 10 MiB), decodes and verifies the JPEG, PNG, or WebP image, applies EXIF orientation, strips source metadata, and re-encodes it before publishing the sanitized bytes. Completion returns 413 and rejects the intent if the sanitized output exceeds 10 MiB; malformed or mismatched images are rejected with 400.',
        'The returned `image_url` is anonymously readable and shareable until it expires 24 hours after publication. Anyone who learns the URL can read and reuse it. Only the same Organization, End User, and environment can complete the upload.',
      ].join('\n\n'),
      parameters: [
        {
          name: 'asset_id',
          in: 'path',
          required: true,
          description:
            'The chart asset ID returned when the upload intent was created.',
          schema: {
            type: 'string',
            pattern: '^chart_[0-9A-HJKMNP-TV-Z]{26}$',
          },
        },
      ],
      successDescription: 'The public image URL and its fixed expiration time.',
    },
    method: 'POST',
    timeoutMs: 10_000,
    path: '/v1/ielts/writing/task1/chart-uploads/:assetId/complete',
    callerAuth: 'api-key',
    requiredScope: 'writing.grade',
    acceptedScopes: ['writing.exercise'],
    organizationResolution: 'caller',
    successStatus: 200,
    publishedIdentityScope: 'user',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: WritingChartAssetResponseSchema,
    errorStatuses: [400, 401, 403, 404, 413, 429, 500, 503],
  },
} as const;

export const WRITING_PRACTICE_PUBLIC_ROUTES = {
  'writing.practiceExercises.standaloneMicro.get': {
    cacheControl: {
      value: 'no-store',
      description:
        'Retained practice exercises contain answer keys and must not be cached.',
    },
    openApi: {
      summary: 'Read a retained standalone Writing micro exercise',
      description:
        'Returns an owner-scoped standalone micro-exercise snapshot without a practice-session plan. Only the same Organization, Environment and End-User ID that created the exercise can read it; any other owner receives 404. Reading spends no provider quota.',
      parameters: [
        {
          name: 'exercise_id',
          in: 'path',
          required: true,
          description:
            'The AIHUB exercise_id returned when the standalone exercise was created.',
          schema: {
            type: 'string',
            pattern:
              '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
          },
        },
      ],
      successDescription: 'The retained standalone micro-exercise snapshot.',
    },
    method: 'GET',
    timeoutMs: 30_000,
    path: '/v2/ielts/writing/micro-exercises/:exerciseId',
    callerAuth: 'api-key',
    requiredScope: 'writing.exercise',
    organizationResolution: 'caller',
    successStatus: 200,
    publishedIdentityScope: 'user',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: StandaloneMicroExerciseResponseEnvelopeSchema,
    errorStatuses: [400, 401, 403, 404, 429, 500, 503],
  },
  'writing.practiceExercises.get': {
    cacheControl: {
      value: 'no-store',
      description:
        'Retained practice exercises contain answer keys and must not be cached.',
    },
    openApi: {
      summary: 'Read a retained Writing exercise',
      description:
        'Returns the immutable Writing exercise snapshot stored when the exercise was created. Session exercises include their planned types; standalone Long Writing has no plan. Only the same Organization, Environment and End-User ID that created the exercise can read it; any other owner receives 404. Reading spends no provider quota.',
      parameters: [
        {
          name: 'exercise_id',
          in: 'path',
          required: true,
          description:
            'The AIHUB exercise_id returned when the exercise was created.',
          schema: {
            type: 'string',
            pattern:
              '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
          },
        },
      ],
      successDescription: 'The retained exercise snapshot.',
    },
    method: 'GET',
    timeoutMs: 30_000,
    path: '/v2/ielts/writing/practice-exercises/:exerciseId',
    callerAuth: 'api-key',
    requiredScope: 'writing.exercise',
    organizationResolution: 'caller',
    successStatus: 200,
    publishedIdentityScope: 'user',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: PracticeExerciseResponseEnvelopeSchema,
    errorStatuses: [400, 401, 403, 404, 429, 500, 503],
  },
  'writing.practiceExercises.attempts.create': {
    cacheControl: {
      value: 'no-store',
      description:
        'Attempt submissions contain learner answers and must not be cached.',
    },
    openApi: {
      summary: 'Submit a retained Writing exercise attempt',
      description:
        'Stores one immutable attempt against a retained exercise owned by the same Organization, Environment and End-User ID. The server verifies the attempt from the retained exercise snapshot and answer key for every objective type and returns the verified score beside the separately stored reported score. `answers` is keyed by `questions_no`: a string for gap filling, choose-from-list and single choice; an array of option letters for multiple choice and reorder; an array of `{ start, end }` UTF-16 spans for annotation. A malformed answer, an unknown question number or an out-of-range value is `400 INVALID_REQUEST` with a field path. Unanswered questions stay in the denominator. Repeating the same Idempotency-Key and body replays the original attempt; reusing the key with another body is a conflict. Submitting spends no provider quota.',
      parameters: [
        {
          name: 'exercise_id',
          in: 'path',
          required: true,
          description:
            'The AIHUB exercise_id returned when the exercise was created.',
          schema: {
            type: 'string',
            pattern:
              '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
          },
        },
      ],
      successDescription: 'The stored attempt with its verified score.',
    },
    method: 'POST',
    timeoutMs: 10_000,
    path: '/v2/ielts/writing/practice-exercises/:exerciseId/attempts',
    callerAuth: 'api-key',
    requiredScope: 'writing.exercise',
    organizationResolution: 'caller',
    successStatus: 200,
    publishedIdentityScope: 'user',
    idempotency: 'required',
    subjectScopedReplay: true,
    requestSchema: SubmitPracticeAttemptRequestSchema,
    responseSchema: PracticeAttemptResponseEnvelopeSchema,
    errorStatuses: [400, 401, 403, 404, 409, 413, 429, 500, 503],
  },
  'writing.practiceExercises.attempts.list': {
    cacheControl: {
      value: 'no-store',
      description:
        'Attempt history contains learner answers and must not be cached.',
    },
    openApi: {
      summary: 'List a retained Writing exercise attempt history',
      description:
        'Returns the immutable attempts of one retained exercise for the same Organization, Environment and End-User ID that owns it; any other owner receives 404. Attempts are newest-first by the server receipt time that AIHUB stamped at submission, with the attempt ID as tie-breaker. `completed_at` is stored informational client data and never orders the page. Each attempt carries the reported score the client sent, the verified score AIHUB established at submission, the selected grade evidence and any grading failure state; later grading never changes an earlier attempt. Cursor pagination accepts `limit` 1-200 (default 20); a cursor is bound to its owner and exercise and cannot be replayed elsewhere. Reading spends no provider quota.',
      parameters: [
        {
          name: 'exercise_id',
          in: 'path',
          required: true,
          description:
            'The AIHUB exercise_id returned when the exercise was created.',
          schema: {
            type: 'string',
            pattern:
              '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
          },
        },
      ],
      successDescription:
        'One page of the exercise attempt history and the next cursor.',
    },
    method: 'GET',
    timeoutMs: 30_000,
    path: '/v2/ielts/writing/practice-exercises/:exerciseId/attempts',
    callerAuth: 'api-key',
    requiredScope: 'writing.exercise',
    organizationResolution: 'caller',
    successStatus: 200,
    publishedIdentityScope: 'user',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: PracticeAttemptListResponseEnvelopeSchema,
    errorStatuses: [400, 401, 403, 404, 429, 500, 503],
  },
} as const;
