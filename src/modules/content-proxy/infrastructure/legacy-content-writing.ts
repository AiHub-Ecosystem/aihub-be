import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type WritingTask1TemplatesResponse,
  WritingTask1TemplatesResponseSchema,
  type WritingTask2TemplatesResponse,
  WritingTask2TemplatesResponseSchema,
} from '@/contracts/writing/v2/templates';
import { encodeCursor } from '@/modules/content-proxy/application/cursor-pagination';
import { LegacyContentTransport } from './legacy-content-transport';

interface LegacyWritingItem {
  readonly id: number;
  readonly question: string;
  readonly typeId: number;
  readonly typeName: string;
  readonly sourceId: number;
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
  readonly bookId?: number;
  readonly bookName?: string;
  readonly testId?: number;
  readonly testName?: string;
}

function isLegacyWritingItem(item: unknown): item is LegacyWritingItem {
  return (
    isRecord(item) &&
    typeof item['id'] === 'number' &&
    typeof item['question'] === 'string' &&
    typeof item['typeId'] === 'number' &&
    typeof item['typeName'] === 'string' &&
    typeof item['sourceId'] === 'number' &&
    typeof item['sourceName'] === 'string' &&
    typeof item['imageAnalysisStatus'] === 'boolean'
  );
}

function mapBaseWritingTemplate(item: LegacyWritingItem) {
  return {
    id: item.id,
    question: item.question,
    type_id: item.typeId,
    type_name: item.typeName,
    source_id: item.sourceId,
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
    ...(item.bookId !== undefined ? { book_id: item.bookId } : {}),
    ...(item.bookName !== undefined ? { book_name: item.bookName } : {}),
    ...(item.testId !== undefined ? { test_id: item.testId } : {}),
    ...(item.testName !== undefined ? { test_name: item.testName } : {}),
  };
}

function paginateSlice<T>(
  items: readonly T[],
  limit: number,
  page: number,
): { readonly paged: readonly T[]; readonly nextCursor: string | null } {
  const startIndex = (page - 1) * limit;
  const paged = items.slice(startIndex, startIndex + limit);
  const nextCursor =
    startIndex + limit < items.length
      ? encodeCursor({ page: page + 1, limit })
      : null;
  return { paged, nextCursor };
}

export async function fetchWritingTask1Templates(
  transport: LegacyContentTransport,
  limit: number,
  page: number,
  requestId: string,
): Promise<WritingTask1TemplatesResponse> {
  const raw = await transport.fetchJson<unknown>(
    `${transport.baseUrl}/api/WritingTemplate`,
    'WritingTemplate',
    { 'x-task-type': 'task 1' },
  );
  if (!Array.isArray(raw) || !raw.every(isLegacyWritingItem)) {
    throw new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: 'Legacy backend returned malformed WritingTemplate payload',
      retryable: false,
    });
  }
  const mapped = raw.map((item) => ({
    task_type: 'Task 1' as const,
    image_url: item.image ?? '',
    ...mapBaseWritingTemplate(item),
  }));
  const { paged, nextCursor } = paginateSlice(mapped, limit, page);
  const response: WritingTask1TemplatesResponse = {
    data: { templates: [...paged], next_cursor: nextCursor },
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
  limit: number,
  page: number,
  requestId: string,
): Promise<WritingTask2TemplatesResponse> {
  const raw = await transport.fetchJson<unknown>(
    `${transport.baseUrl}/api/WritingTemplate`,
    'WritingTemplate',
    { 'x-task-type': 'task 2' },
  );
  if (!Array.isArray(raw) || !raw.every(isLegacyWritingItem)) {
    throw new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: 'Legacy backend returned malformed WritingTemplate payload',
      retryable: false,
    });
  }
  const mapped = raw.map((item) => ({
    task_type: 'Task 2' as const,
    ...mapBaseWritingTemplate(item),
  }));
  const { paged, nextCursor } = paginateSlice(mapped, limit, page);
  const response: WritingTask2TemplatesResponse = {
    data: { templates: [...paged], next_cursor: nextCursor },
    meta: { request_id: requestId },
  };
  transport.assertValid(
    WritingTask2TemplatesResponseSchema,
    response,
    'WritingTask2TemplatesResponse',
  );
  return response;
}
