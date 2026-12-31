import {
  Controller,
  Get,
  Inject,
  Param,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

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

async function withCallerSignal<T>(
  request: FastifyRequest,
  reply: FastifyReply | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  if (reply === undefined) return work(controller.signal);
  const close = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  const aborted = () => controller.abort();
  if (request.raw.destroyed || reply.raw.destroyed) aborted();
  request.raw.once('aborted', aborted);
  reply.raw.once('close', close);
  try {
    return await work(controller.signal);
  } finally {
    reply.raw.off('close', close);
    request.raw.off('aborted', aborted);
  }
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
    @Res({ passthrough: true }) reply?: FastifyReply,
  ): Promise<ListeningTestResponse> {
    return withCallerSignal(request, reply, async (signal) =>
      this.client.fetchListeningTest(
        parseTestId(params),
        String(request.id),
        signal,
      ),
    );
  }

  @Get('v2/ielts/reading/tests/:id')
  async getReadingTest(
    @Param() params: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ): Promise<ReadingTestResponse> {
    return withCallerSignal(request, reply, async (signal) =>
      this.client.fetchReadingTest(
        parseTestId(params),
        String(request.id),
        signal,
      ),
    );
  }

  @Get('v2/ielts/writing/task1/templates')
  async getWritingTask1Templates(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ): Promise<WritingTask1TemplatesResponse> {
    parseRequestQuery(PracticeContentPaginationQuerySchema, request.query);
    return withCallerSignal(request, reply, async (signal) =>
      this.client.fetchWritingTask1Templates(String(request.id), signal),
    );
  }

  @Get('v2/ielts/writing/task2/templates')
  async getWritingTask2Templates(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ): Promise<WritingTask2TemplatesResponse> {
    parseRequestQuery(PracticeContentPaginationQuerySchema, request.query);
    return withCallerSignal(request, reply, async (signal) =>
      this.client.fetchWritingTask2Templates(String(request.id), signal),
    );
  }

  @Get('v2/ielts/speaking/library')
  async getSpeakingLibrary(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ): Promise<SpeakingLibraryResponse> {
    parseRequestQuery(PracticeContentPaginationQuerySchema, request.query);
    return withCallerSignal(request, reply, async (signal) =>
      this.client.fetchSpeakingLibrary(String(request.id), signal),
    );
  }

  @Get('v2/ielts/listening/tests')
  async getListeningTests(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ): Promise<ListeningTestsResponse> {
    parseRequestQuery(PracticeContentPaginationQuerySchema, request.query);
    return withCallerSignal(request, reply, async (signal) =>
      this.client.fetchListeningTests(String(request.id), signal),
    );
  }

  @Get('v2/ielts/reading/tests')
  async getReadingTests(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ): Promise<ReadingTestsResponse> {
    parseRequestQuery(PracticeContentPaginationQuerySchema, request.query);
    return withCallerSignal(request, reply, async (signal) =>
      this.client.fetchReadingTests(String(request.id), signal),
    );
  }
}
