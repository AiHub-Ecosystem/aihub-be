import type {
  ListeningTestResponse,
  ReadingTestResponse,
} from '@/contracts/practice/v2/test-detail';
import type {
  ListeningTestsResponse,
  ReadingTestsResponse,
} from '@/contracts/practice/v2/tests';
import type { SpeakingLibraryResponse } from '@/contracts/speaking/v2/library';
import type {
  WritingTask1TemplatesResponse,
  WritingTask2TemplatesResponse,
} from '@/contracts/writing/v2/templates';

export const FETCH_LEGACY_CONTENT_PORT = Symbol('FETCH_LEGACY_CONTENT_PORT');

export interface FetchLegacyContentPort {
  fetchListeningTest(
    id: number,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ListeningTestResponse>;
  fetchReadingTest(
    id: number,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ReadingTestResponse>;

  fetchWritingTask1Templates(
    requestId: string,
    signal?: AbortSignal,
  ): Promise<WritingTask1TemplatesResponse>;

  fetchWritingTask2Templates(
    requestId: string,
    signal?: AbortSignal,
  ): Promise<WritingTask2TemplatesResponse>;

  fetchSpeakingLibrary(
    requestId: string,
    signal?: AbortSignal,
  ): Promise<SpeakingLibraryResponse>;

  fetchListeningTests(
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ListeningTestsResponse>;

  fetchReadingTests(
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ReadingTestsResponse>;
}
