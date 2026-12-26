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
    private readonly random: () => number = Math.random,
  ) {
    this.transport = new LegacyContentTransport(baseUrl, fetchFn, internalKey);
  }

  async fetchWritingTask1Templates(
    requestId: string,
  ): Promise<WritingTask1TemplatesResponse> {
    return fetchWritingTask1Templates(this.transport, requestId, this.random);
  }

  async fetchWritingTask2Templates(
    requestId: string,
  ): Promise<WritingTask2TemplatesResponse> {
    return fetchWritingTask2Templates(this.transport, requestId, this.random);
  }

  async fetchSpeakingLibrary(
    requestId: string,
  ): Promise<SpeakingLibraryResponse> {
    return fetchSpeakingLibrary(this.transport, requestId, this.random);
  }

  async fetchListeningTests(
    requestId: string,
  ): Promise<ListeningTestsResponse> {
    return fetchListeningTests(this.transport, requestId, this.random);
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

  async fetchReadingTests(requestId: string): Promise<ReadingTestsResponse> {
    return fetchReadingTests(this.transport, requestId, this.random);
  }
}
