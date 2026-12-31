import { Value } from '@sinclair/typebox/value';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type ListeningTestResponse,
  ListeningTestSchema,
  type ReadingTestResponse,
  ReadingTestSchema,
} from '@/contracts/practice/v2/test-detail';
import {
  type ListeningTestsResponse,
  ListeningTestsResponseSchema,
  type ReadingTestsResponse,
  ReadingTestsResponseSchema,
} from '@/contracts/practice/v2/tests';
import {
  type PagedLegacyItems,
  fetchRandomPagedItem,
} from '@/modules/content-proxy/application/random-selection';
import {
  LegacyContentTransport,
  PRACTICE_CONTENT_FAILURE_MESSAGE,
  isValidTotalPages,
} from './legacy-content-transport';

interface LegacyPracticeTestItem {
  readonly id: number;
  readonly test_id: number;
  readonly parts: number[];
  readonly title: string;
  readonly source: string;
  readonly total_questions: number;
  readonly estimated_minutes: number;
  readonly difficulty: string;
  readonly unit: string;
  readonly question_types: string[];
  readonly topic?: string;
  readonly duration_seconds?: number;
  readonly thumbnail_url?: string;
  readonly audio_url?: string;
  readonly word_count?: number;
}

interface LegacyPracticeTestsResponse {
  readonly total_pages: number;
  readonly items: readonly LegacyPracticeTestItem[];
}

function isLegacyPracticeTestsResponse(
  value: unknown,
): value is LegacyPracticeTestsResponse {
  return (
    isRecord(value) &&
    isValidTotalPages(value['total_pages']) &&
    Array.isArray(value['items']) &&
    value['items'].every(
      (item) =>
        isRecord(item) &&
        typeof item['id'] === 'number' &&
        typeof item['test_id'] === 'number' &&
        item['id'] === item['test_id'] &&
        Array.isArray(item['parts']) &&
        typeof item['title'] === 'string' &&
        typeof item['source'] === 'string' &&
        typeof item['total_questions'] === 'number',
    )
  );
}

function mapBasePracticeTest(item: LegacyPracticeTestItem) {
  return {
    id: item.id,
    parts: item.parts,
    title: item.title,
    source: item.source,
    total_questions: item.total_questions,
    estimated_minutes: item.estimated_minutes,
    difficulty: item.difficulty,
    unit: item.unit,
    question_types: item.question_types,
  };
}

async function fetchPracticeTestPage(
  transport: LegacyContentTransport,
  path: string,
  resource: string,
  page: number,
  signal?: AbortSignal,
): Promise<PagedLegacyItems<LegacyPracticeTestItem>> {
  const raw = await transport.fetchJson<unknown>(
    `${transport.baseUrl}${path}?page=${page}&pageSize=1&unitMode=full`,
    resource,
    {},
    signal,
  );
  if (!isLegacyPracticeTestsResponse(raw)) {
    throw new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: PRACTICE_CONTENT_FAILURE_MESSAGE,
      retryable: false,
      diagnostic:
        `content_proxy:legacy_backend:malformed_resource:${resource}`.slice(
          0,
          400,
        ),
    });
  }
  return { totalPages: raw.total_pages, items: raw.items };
}

export async function fetchListeningTests(
  transport: LegacyContentTransport,
  requestId: string,
  random: () => number,
  signal?: AbortSignal,
): Promise<ListeningTestsResponse> {
  const selected = await fetchRandomPagedItem(
    async (page) =>
      fetchPracticeTestPage(
        transport,
        '/v1/listening/tests',
        'ListeningTests',
        page,
        signal,
      ),
    random,
  );
  const mapped = selected.map((item) => ({
    ...mapBasePracticeTest(item),
    ...(item.topic !== undefined ? { topic: item.topic } : {}),
    ...(item.duration_seconds !== undefined
      ? { duration_seconds: item.duration_seconds }
      : {}),
    ...(item.thumbnail_url !== undefined
      ? { thumbnail_url: item.thumbnail_url }
      : {}),
    ...(item.audio_url !== undefined ? { audio_url: item.audio_url } : {}),
  }));
  const response: ListeningTestsResponse = {
    data: { tests: mapped, next_cursor: null },
    meta: { request_id: requestId },
  };
  transport.assertValid(
    ListeningTestsResponseSchema,
    response,
    'ListeningTestsResponse',
  );
  return response;
}

export async function fetchReadingTests(
  transport: LegacyContentTransport,
  requestId: string,
  random: () => number,
  signal?: AbortSignal,
): Promise<ReadingTestsResponse> {
  const selected = await fetchRandomPagedItem(
    async (page) =>
      fetchPracticeTestPage(
        transport,
        '/v1/reading/tests',
        'ReadingTests',
        page,
        signal,
      ),
    random,
  );
  const mapped = selected.map((item) => ({
    ...mapBasePracticeTest(item),
    ...(item.word_count !== undefined ? { word_count: item.word_count } : {}),
    ...(item.thumbnail_url !== undefined
      ? { thumbnail_url: item.thumbnail_url }
      : {}),
  }));
  const response: ReadingTestsResponse = {
    data: { tests: mapped, next_cursor: null },
    meta: { request_id: requestId },
  };
  transport.assertValid(
    ReadingTestsResponseSchema,
    response,
    'ReadingTestsResponse',
  );
  return response;
}

function contractViolation(): AppError {
  return new AppError({
    code: 'AI_SERVICE_CONTRACT_VIOLATION',
    message: PRACTICE_CONTENT_FAILURE_MESSAGE,
    retryable: false,
    diagnostic: 'content_proxy:legacy_backend:malformed_test_detail',
  });
}

async function fetchTestDetail(
  transport: LegacyContentTransport,
  path: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await transport.fetchJson<unknown>(
      `${transport.baseUrl}${path}`,
      'TestDetail',
      {},
      signal,
    );
  } catch (error) {
    if (error instanceof AppError && error.downstreamStatus === 404) {
      throw new AppError({
        code: 'NOT_FOUND',
        message: 'Practice test not found',
        retryable: false,
        ...(error.diagnostic === undefined
          ? {}
          : { diagnostic: error.diagnostic }),
      });
    }
    throw error;
  }
}

export async function fetchListeningTest(
  transport: LegacyContentTransport,
  id: number,
  requestId: string,
  signal?: AbortSignal,
): Promise<ListeningTestResponse> {
  const raw = await fetchTestDetail(
    transport,
    `/v1/listening/tests/${id}`,
    signal,
  );
  if (!isRecord(raw) || !isRecord(raw['audios'])) throw contractViolation();
  // The closed schema is the recursive field allowlist, including nested content.
  const test = Value.Clean(ListeningTestSchema, {
    ...raw,
    audios: Object.values(raw['audios']),
  });
  if (!Value.Check(ListeningTestSchema, test) || test.id !== id) {
    throw contractViolation();
  }
  const audioIds = new Set(test.audios.map((audio) => audio.id));
  if (test.parts.some((part) => !audioIds.has(part.audio_id))) {
    throw contractViolation();
  }
  return { data: { test }, meta: { request_id: requestId } };
}

export async function fetchReadingTest(
  transport: LegacyContentTransport,
  id: number,
  requestId: string,
  signal?: AbortSignal,
): Promise<ReadingTestResponse> {
  const raw = await fetchTestDetail(
    transport,
    `/v1/reading/tests/${id}?includePassages=true`,
    signal,
  );
  const test = Value.Clean(ReadingTestSchema, raw);
  if (!Value.Check(ReadingTestSchema, test) || test.id !== id) {
    throw contractViolation();
  }
  return { data: { test }, meta: { request_id: requestId } };
}
