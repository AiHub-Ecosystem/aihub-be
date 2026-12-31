import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type SpeakingLibraryResponse,
  SpeakingLibraryResponseSchema,
} from '@/contracts/speaking/v2/library';
import {
  type PagedLegacyItems,
  fetchRandomPagedItem,
} from '@/modules/content-proxy/application/random-selection';
import {
  LegacyContentTransport,
  PRACTICE_CONTENT_FAILURE_MESSAGE,
  isValidTotalPages,
} from './legacy-content-transport';

interface LegacySpeakingItem {
  readonly id: number;
  readonly topic: string;
  readonly subtopic: string;
  readonly part: number;
  readonly difficulty: string;
  readonly permanentTopic: boolean;
  readonly source: string;
  readonly questions: string[];
  readonly createdAt: string;
  readonly imageUrl?: string;
  readonly forecast?: string;
  readonly topicType?: string;
  readonly cueCard?: string[];
}

interface LegacySpeakingResponse {
  readonly totalPages: number;
  readonly items: readonly LegacySpeakingItem[];
}

function isLegacySpeakingResponse(
  value: unknown,
): value is LegacySpeakingResponse {
  return (
    isRecord(value) &&
    isValidTotalPages(value['totalPages']) &&
    Array.isArray(value['items']) &&
    value['items'].every(
      (item) =>
        isRecord(item) &&
        typeof item['id'] === 'number' &&
        typeof item['topic'] === 'string' &&
        typeof item['part'] === 'number' &&
        Array.isArray(item['questions']),
    )
  );
}

async function fetchSpeakingPage(
  transport: LegacyContentTransport,
  page: number,
  signal?: AbortSignal,
): Promise<PagedLegacyItems<LegacySpeakingItem>> {
  const raw = await transport.fetchJson<unknown>(
    `${transport.baseUrl}/api/Speaking/library?page=${page}&pageSize=1`,
    'SpeakingLibrary',
    {},
    signal,
  );
  if (!isLegacySpeakingResponse(raw)) {
    throw new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: PRACTICE_CONTENT_FAILURE_MESSAGE,
      retryable: false,
      diagnostic:
        'content_proxy:legacy_backend:malformed_resource:SpeakingLibrary',
    });
  }
  return { totalPages: raw.totalPages, items: raw.items };
}

export async function fetchSpeakingLibrary(
  transport: LegacyContentTransport,
  requestId: string,
  random: () => number,
  signal?: AbortSignal,
): Promise<SpeakingLibraryResponse> {
  const selected = await fetchRandomPagedItem(
    async (page) => fetchSpeakingPage(transport, page, signal),
    random,
  );
  const mapped = selected.map((item) => ({
    id: item.id,
    topic: item.topic,
    subtopic: item.subtopic,
    part: item.part,
    difficulty: item.difficulty,
    permanent_topic: Boolean(item.permanentTopic),
    source: item.source,
    questions: item.questions,
    created_at: item.createdAt,
    ...(item.imageUrl !== undefined ? { image_url: item.imageUrl } : {}),
    ...(item.forecast !== undefined ? { forecast: item.forecast } : {}),
    ...(item.topicType !== undefined ? { topic_type: item.topicType } : {}),
    ...(item.cueCard !== undefined ? { cue_card: item.cueCard } : {}),
  }));
  const response: SpeakingLibraryResponse = {
    data: { topics: mapped, next_cursor: null },
    meta: { request_id: requestId },
  };
  transport.assertValid(
    SpeakingLibraryResponseSchema,
    response,
    'SpeakingLibraryResponse',
  );
  return response;
}
