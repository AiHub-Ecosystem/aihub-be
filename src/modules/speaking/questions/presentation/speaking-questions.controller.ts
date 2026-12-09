import { Controller, Get, Inject, Req } from '@nestjs/common';
import type { Static } from '@sinclair/typebox';
import type { FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES, publicRoutePaths } from '@/catalog/public-routes';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  type SpeakingPart,
  SpeakingQuestionsQuerySchema,
  type SpeakingQuestionsResponse,
} from '@/contracts/speaking/questions';
import {
  SPEAKING_AUDIO_STORAGE,
  type SpeakingAudioStoragePort,
} from '@/modules/speaking/questions/application/speaking-audio-storage.port';
import { listSpeakingQuestions } from '@/modules/speaking/questions/application/speaking-question-catalog';

type SpeakingPartQueryValue = Static<
  typeof SpeakingQuestionsQuerySchema
>['part'];

function parsePart(value: SpeakingPartQueryValue): SpeakingPart | undefined {
  if (value === undefined) {
    return undefined;
  }

  switch (value) {
    case '1':
      return 1;
    case '2':
      return 2;
    case '3':
      return 3;
    default:
      throw invalidRequest();
  }
}

@Controller()
export class SpeakingQuestionsController {
  constructor(
    @Inject(SPEAKING_AUDIO_STORAGE)
    private readonly storage: SpeakingAudioStoragePort,
  ) {}

  @Get(publicRoutePaths(PUBLIC_ROUTES['speaking.questions']))
  async list(
    @Req() request: FastifyRequest,
  ): Promise<SpeakingQuestionsResponse> {
    const query = parseRequestQuery(
      SpeakingQuestionsQuerySchema,
      request.query,
    );
    const part = parsePart(query.part);
    const questions = await listSpeakingQuestions(this.storage, part);

    return {
      data: {
        part: part ?? null,
        questions: questions.map((question) => ({
          question_id: question.id,
          part: question.part,
          prompt_text: question.promptText,
          audio_url: question.audioUrl,
        })),
      },
      meta: {
        request_id: String(request.id),
        service: 'speaking',
        operation: 'speaking.questions',
      },
    };
  }
}
