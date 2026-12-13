import { fetch as undiciFetch } from 'undici/index.js';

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
import type { FetchLegacyContentPort } from '@/modules/content-proxy/application/legacy-content.port';
import {
  fetchListeningTest,
  fetchListeningTests,
  fetchReadingTest,
  fetchReadingTests,
} from './legacy-content-practice-tests';
import { fetchSpeakingLibrary } from './legacy-content-speaking';
import { LegacyContentTransport } from './legacy-content-transport';
import {
  fetchWritingTask1Templates,
  fetchWritingTask2Templates,
} from './legacy-content-writing';

export class HttpLegacyContentClient implements FetchLegacyContentPort {
  private readonly transport: LegacyContentTransport;

  /** Without `internalKey` the requests go upstream with no key (#2250). */
  constructor(
    baseUrl: string,
    fetchFn: typeof undiciFetch = undiciFetch,
    internalKey?: string,
  ) {
    this.transport = new LegacyContentTransport(baseUrl, fetchFn, internalKey);
  }

  async fetchWritingTask1Templates(
    limit: number,
    page: number,
    requestId: string,
  ): Promise<WritingTask1TemplatesResponse> {
    return fetchWritingTask1Templates(this.transport, limit, page, requestId);
  }

  async fetchWritingTask2Templates(
    limit: number,
    page: number,
    requestId: string,
  ): Promise<WritingTask2TemplatesResponse> {
    return fetchWritingTask2Templates(this.transport, limit, page, requestId);
  }

  async fetchSpeakingLibrary(
    limit: number,
    page: number,
    requestId: string,
  ): Promise<SpeakingLibraryResponse> {
    return fetchSpeakingLibrary(this.transport, limit, page, requestId);
  }

  async fetchListeningTests(
    limit: number,
    page: number,
    requestId: string,
  ): Promise<ListeningTestsResponse> {
    return fetchListeningTests(this.transport, limit, page, requestId);
  }

  async fetchListeningTest(
    id: number,
    requestId: string,
  ): Promise<ListeningTestResponse> {
    return fetchListeningTest(this.transport, id, requestId);
  }

  async fetchReadingTest(
    id: number,
    requestId: string,
  ): Promise<ReadingTestResponse> {
    return fetchReadingTest(this.transport, id, requestId);
  }

  async fetchReadingTests(
    limit: number,
    page: number,
    requestId: string,
  ): Promise<ReadingTestsResponse> {
    return fetchReadingTests(this.transport, limit, page, requestId);
  }
}
