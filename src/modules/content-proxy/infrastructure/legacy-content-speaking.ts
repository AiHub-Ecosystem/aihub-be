import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type SpeakingLibraryResponse,
  SpeakingLibraryResponseSchema,
} from '@/contracts/speaking/v2/library';
import { encodeCursor } from '@/modules/content-proxy/application/cursor-pagination';
import { LegacyContentTransport } from './legacy-content-transport';

interface LegacySpeakingItem {
  readonly id: number;
  readonly originalId: number;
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
  readonly totalPages?: number;
  readonly items: readonly LegacySpeakingItem[];
}

function isLegacySpeakingResponse(
  value: unknown,
): value is LegacySpeakingResponse {
  return (
    isRecord(value) &&
    Array.isArray(value['items']) &&
    value['items'].every(
      (item) =>
        isRecord(item) &&
        typeof item['id'] === 'number' &&
        typeof item['originalId'] === 'number' &&
        typeof item['topic'] === 'string' &&
        typeof item['part'] === 'number' &&
        Array.isArray(item['questions']),
    )
  );
}

export async function fetchSpeakingLibrary(
  transport: LegacyContentTransport,
  limit: number,
  page: number,
  requestId: string,
): Promise<SpeakingLibraryResponse> {
  const raw = await transport.fetchJson<unknown>(
    `${transport.baseUrl}/api/Speaking/library?page=${page}&pageSize=${limit}`,
    'SpeakingLibrary',
  );
  if (!isLegacySpeakingResponse(raw)) {
    throw new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: 'Legacy backend returned malformed SpeakingLibrary payload',
      retryable: false,
    });
  }
  const mapped = raw.items.map((item) => ({
    id: item.id,
    original_id: item.originalId,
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
  const totalPages = raw.totalPages ?? 0;
  const nextCursor =
    page < totalPages ? encodeCursor({ page: page + 1, limit }) : null;
  const response: SpeakingLibraryResponse = {
    data: { topics: mapped, next_cursor: nextCursor },
    meta: { request_id: requestId },
  };
  transport.assertValid(
    SpeakingLibraryResponseSchema,
    response,
    'SpeakingLibraryResponse',
  );
  return response;
}
