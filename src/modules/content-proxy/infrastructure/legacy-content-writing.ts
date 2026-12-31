import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type WritingTask1TemplatesResponse,
  WritingTask1TemplatesResponseSchema,
  type WritingTask2TemplatesResponse,
  WritingTask2TemplatesResponseSchema,
} from '@/contracts/writing/v2/templates';
import { pickAtMostOne } from '@/modules/content-proxy/application/random-selection';
import {
  LegacyContentTransport,
  PRACTICE_CONTENT_FAILURE_MESSAGE,
} from './legacy-content-transport';

interface LegacyWritingItem {
  readonly id: number;
  readonly question: string;
  readonly typeName: string;
  readonly sourceName: string;
  readonly imageAnalysisStatus: boolean;
  readonly image?: string;
  readonly title?: string;
  readonly questionType?: string;
  readonly subtype?: string;
  readonly sourceDetail?: string;
  readonly examDate?: string;
  readonly topic?: string;
  readonly difficulty?: string;
  readonly bookName?: string;
  readonly testName?: string;
}

function isLegacyWritingItem(item: unknown): item is LegacyWritingItem {
  return (
    isRecord(item) &&
    typeof item['id'] === 'number' &&
    typeof item['question'] === 'string' &&
    typeof item['typeName'] === 'string' &&
    typeof item['sourceName'] === 'string' &&
    typeof item['imageAnalysisStatus'] === 'boolean'
  );
}

function mapBaseWritingTemplate(item: LegacyWritingItem) {
  return {
    id: item.id,
    question: item.question,
    type_name: item.typeName,
    source_name: item.sourceName,
    image_analysis_status: Boolean(item.imageAnalysisStatus),
    ...(item.title !== undefined ? { title: item.title } : {}),
    ...(item.questionType !== undefined
      ? { question_type: item.questionType }
      : {}),
    ...(item.subtype !== undefined ? { subtype: item.subtype } : {}),
    ...(item.sourceDetail !== undefined
      ? { source_detail: item.sourceDetail }
      : {}),
    ...(item.examDate !== undefined ? { exam_date: item.examDate } : {}),
    ...(item.topic !== undefined ? { topic: item.topic } : {}),
    ...(item.difficulty !== undefined ? { difficulty: item.difficulty } : {}),
    ...(item.bookName !== undefined ? { book_name: item.bookName } : {}),
    ...(item.testName !== undefined ? { test_name: item.testName } : {}),
  };
}

export async function fetchWritingTask1Templates(
  transport: LegacyContentTransport,
  requestId: string,
  random: () => number,
  signal?: AbortSignal,
): Promise<WritingTask1TemplatesResponse> {
  const raw = await transport.fetchJson<unknown>(
    `${transport.baseUrl}/api/WritingTemplate`,
    'WritingTemplate',
    { 'x-task-type': 'task 1' },
    signal,
  );
  if (!Array.isArray(raw) || !raw.every(isLegacyWritingItem)) {
    throw new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: PRACTICE_CONTENT_FAILURE_MESSAGE,
      retryable: false,
      diagnostic:
        'content_proxy:legacy_backend:malformed_resource:WritingTemplate',
    });
  }
  const mapped = raw.map((item) => ({
    task_type: 'Task 1' as const,
    image_url: item.image ?? '',
    ...mapBaseWritingTemplate(item),
  }));
  const response: WritingTask1TemplatesResponse = {
    data: { templates: [...pickAtMostOne(mapped, random)], next_cursor: null },
    meta: { request_id: requestId },
  };
  transport.assertValid(
    WritingTask1TemplatesResponseSchema,
    response,
    'WritingTask1TemplatesResponse',
  );
  return response;
}

export async function fetchWritingTask2Templates(
  transport: LegacyContentTransport,
  requestId: string,
  random: () => number,
  signal?: AbortSignal,
): Promise<WritingTask2TemplatesResponse> {
  const raw = await transport.fetchJson<unknown>(
    `${transport.baseUrl}/api/WritingTemplate`,
    'WritingTemplate',
    { 'x-task-type': 'task 2' },
    signal,
  );
  if (!Array.isArray(raw) || !raw.every(isLegacyWritingItem)) {
    throw new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: PRACTICE_CONTENT_FAILURE_MESSAGE,
      retryable: false,
      diagnostic:
        'content_proxy:legacy_backend:malformed_resource:WritingTemplate',
    });
  }
  const mapped = raw.map((item) => ({
    task_type: 'Task 2' as const,
    ...mapBaseWritingTemplate(item),
  }));
  const response: WritingTask2TemplatesResponse = {
    data: { templates: [...pickAtMostOne(mapped, random)], next_cursor: null },
    meta: { request_id: requestId },
  };
  transport.assertValid(
    WritingTask2TemplatesResponseSchema,
    response,
    'WritingTask2TemplatesResponse',
  );
  return response;
}
