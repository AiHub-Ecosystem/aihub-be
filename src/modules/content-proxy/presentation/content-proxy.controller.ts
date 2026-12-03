import { Controller, Get, Inject, Param, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import { PracticeContentPaginationQuerySchema } from '@/contracts/practice/v2/pagination-query';
import {
  type ListeningTestResponse,
  PracticeTestPathSchema,
  type ReadingTestResponse,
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
import {
  decodeCursor,
  parseLimit,
} from '@/modules/content-proxy/application/cursor-pagination';
import {
  FETCH_LEGACY_CONTENT_PORT,
  type FetchLegacyContentPort,
} from '@/modules/content-proxy/application/legacy-content.port';
import { PracticeContentApiKeyGuard } from '@/modules/identity/public/practice-content-api-key-guard';
import { ContentRateLimitGuard } from './content-rate-limit.guard';

function parseTestId(params: unknown): number {
  const { id } = parseRequestQuery(PracticeTestPathSchema, params);
  const testId = Number(id);
  if (testId > 2147483647) throw invalidRequest();
  return testId;
}

@Controller()
@UseGuards(PracticeContentApiKeyGuard, ContentRateLimitGuard)
export class ContentProxyController {
  constructor(
    @Inject(FETCH_LEGACY_CONTENT_PORT)
    private readonly client: FetchLegacyContentPort,
  ) {}

  @Get('v2/ielts/listening/tests/:id')
  async getListeningTest(
    @Param() params: unknown,
    @Req() request: FastifyRequest,
  ): Promise<ListeningTestResponse> {
    return this.client.fetchListeningTest(
      parseTestId(params),
      String(request.id),
    );
  }

  @Get('v2/ielts/reading/tests/:id')
  async getReadingTest(
    @Param() params: unknown,
    @Req() request: FastifyRequest,
  ): Promise<ReadingTestResponse> {
    return this.client.fetchReadingTest(
      parseTestId(params),
      String(request.id),
    );
  }

  @Get('v2/ielts/writing/task1/templates')
  async getWritingTask1Templates(
    @Req() request: FastifyRequest,
  ): Promise<WritingTask1TemplatesResponse> {
    const query = parseRequestQuery(
      PracticeContentPaginationQuerySchema,
      request.query,
    );
    const limit = parseLimit(query.limit);
    const cursor = decodeCursor(query.cursor, limit);
    return this.client.fetchWritingTask1Templates(
      limit,
      cursor.page,
      String(request.id),
    );
  }

  @Get('v2/ielts/writing/task2/templates')
  async getWritingTask2Templates(
    @Req() request: FastifyRequest,
  ): Promise<WritingTask2TemplatesResponse> {
    const query = parseRequestQuery(
      PracticeContentPaginationQuerySchema,
      request.query,
    );
    const limit = parseLimit(query.limit);
    const cursor = decodeCursor(query.cursor, limit);
    return this.client.fetchWritingTask2Templates(
      limit,
      cursor.page,
      String(request.id),
    );
  }

  @Get('v2/ielts/speaking/library')
  async getSpeakingLibrary(
    @Req() request: FastifyRequest,
  ): Promise<SpeakingLibraryResponse> {
    const query = parseRequestQuery(
      PracticeContentPaginationQuerySchema,
      request.query,
    );
    const limit = parseLimit(query.limit);
    const cursor = decodeCursor(query.cursor, limit);
    return this.client.fetchSpeakingLibrary(
      limit,
      cursor.page,
      String(request.id),
    );
  }

  @Get('v2/ielts/listening/tests')
  async getListeningTests(
    @Req() request: FastifyRequest,
  ): Promise<ListeningTestsResponse> {
    const query = parseRequestQuery(
      PracticeContentPaginationQuerySchema,
      request.query,
    );
    const limit = parseLimit(query.limit);
    const cursor = decodeCursor(query.cursor, limit);
    return this.client.fetchListeningTests(
      limit,
      cursor.page,
      String(request.id),
    );
  }

  @Get('v2/ielts/reading/tests')
  async getReadingTests(
    @Req() request: FastifyRequest,
  ): Promise<ReadingTestsResponse> {
    const query = parseRequestQuery(
      PracticeContentPaginationQuerySchema,
      request.query,
    );
    const limit = parseLimit(query.limit);
    const cursor = decodeCursor(query.cursor, limit);
    return this.client.fetchReadingTests(
      limit,
      cursor.page,
      String(request.id),
    );
  }
}
