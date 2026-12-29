import multipart from '@fastify/multipart';
import { Injectable } from '@nestjs/common';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError, timeoutError } from '@/common/errors/app-error';
import type {
  SpeakingAudio,
  SpeakingGradeInput,
} from '@/contracts/speaking/grading';
import type { SpeakingV2QuestionGradeInput } from '@/contracts/speaking/v2/inputs';
import type {
  SpeakingMultipartParserPort,
  SpeakingMultipartSource,
} from '@/modules/speaking/grading/application/speaking-multipart-parser.port';

import {
  ALLOWED_EXTENSIONS,
  MULTIPART_LIMITS,
  type MultipartRegistrableInstance,
  type Reject,
  extensionOf,
  frameworkToken,
  isFileTooLarge,
  matchesAudioExtension,
  parseFields,
  parseQuestionFieldsV2,
  payloadTooLarge,
  readAudio,
  rejectionFor,
} from './fastify-speaking-multipart.support';

export { ALLOWED_EXTENSIONS };

@Injectable()
export class FastifySpeakingMultipartParser
  implements SpeakingMultipartParserPort
{
  async parse(
    source: SpeakingMultipartSource,
    signal: AbortSignal,
    authenticated = false,
  ): Promise<SpeakingGradeInput> {
    return this.readMultipart(source, signal, authenticated, parseFields);
  }

  async parseQuestionV2(
    source: SpeakingMultipartSource,
    signal: AbortSignal,
    authenticated = false,
  ): Promise<SpeakingV2QuestionGradeInput> {
    return this.readMultipart(
      source,
      signal,
      authenticated,
      parseQuestionFieldsV2,
    );
  }

  private async readMultipart<TFields>(
    source: SpeakingMultipartSource,
    signal: AbortSignal,
    authenticated: boolean,
    parseFieldValues: (
      fields: ReadonlyMap<string, string>,
      reject: Reject,
    ) => TFields,
  ): Promise<TFields & { readonly audio: SpeakingAudio }> {
    const reject = rejectionFor(authenticated);
    const fields = new Map<string, string>();
    let audio: SpeakingAudio | undefined;
    const abort = (): void => source.abort();
    signal.addEventListener('abort', abort, { once: true });

    try {
      for await (const part of source.parts(MULTIPART_LIMITS)) {
        if (part.type === 'file') {
          if (audio !== undefined || part.fieldname !== 'audio') {
            throw reject(
              'multipart:audio-field',
              { '/audio': 'Exactly one audio field is required' },
              'Exactly one audio field is required',
            );
          }
          if (!ALLOWED_EXTENSIONS.has(extensionOf(part.filename))) {
            throw reject(
              'multipart:audio-format',
              { '/audio': 'Audio format is not supported' },
              'Audio format is not supported',
            );
          }

          const blob = await readAudio(part, signal);
          const extension = extensionOf(part.filename);
          if (!(await matchesAudioExtension(extension, blob))) {
            throw reject(
              'multipart:audio-content',
              {
                '/audio': 'Audio content does not match its file extension',
              },
              'Audio content does not match its file extension',
            );
          }

          audio = {
            blob,
            filename: part.filename,
            contentType: part.contentType,
          };
          continue;
        }

        if (fields.has(part.fieldname)) {
          throw reject('multipart:duplicate-field', {
            [`/${part.fieldname}`]: 'Field sent more than once',
          });
        }
        if (part.truncated) {
          throw payloadTooLarge();
        }
        if (typeof part.value !== 'string') {
          throw reject('multipart:non-text-field', {
            [`/${part.fieldname}`]: 'Expected text',
          });
        }
        fields.set(part.fieldname, part.value);
      }
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      if (isFileTooLarge(error)) {
        throw payloadTooLarge();
      }
      if (signal.aborted) {
        throw timeoutError();
      }
      const token = frameworkToken(error);
      throw reject(token ?? 'multipart:unreadable-body');
    } finally {
      signal.removeEventListener('abort', abort);
    }

    if (audio === undefined) {
      throw reject(
        'multipart:audio-missing',
        { '/audio': 'An audio file is required' },
        'Audio must be at least 100 bytes',
      );
    }
    if (audio.blob.size < 100) {
      throw reject(
        'multipart:audio-too-small',
        { '/audio': 'Audio must be at least 100 bytes' },
        'Audio must be at least 100 bytes',
      );
    }

    return { audio, ...parseFieldValues(fields, reject) };
  }
}

export function registerSpeakingMultipartParser(
  instance: MultipartRegistrableInstance,
): void {
  // Fastify's global bodyLimit is intentionally small for JSON routes. The
  // multipart route gets its catalog wire limit at route registration time so
  // the parser can stream a full-size audio file plus its multipart framing
  // without widening JSON routes. Per-file enforcement stays at the 25 MiB
  // provider cap above.
  Reflect.apply(instance.addHook.bind(instance), instance, [
    'onRoute',
    (route: {
      url?: string;
      method?: string | readonly string[];
      bodyLimit?: number;
    }): void => {
      const methods = Array.isArray(route.method)
        ? route.method
        : [route.method];
      if (
        route.url === '/v1/ielts/speaking/grading' &&
        methods.includes('POST')
      ) {
        route.bodyLimit = OPERATION_CATALOG['speaking.grading'].maxBodyBytes;
      }
      if (
        route.url === OPERATION_CATALOG['speaking.v2.question-grading'].path &&
        methods.includes('POST')
      ) {
        route.bodyLimit =
          OPERATION_CATALOG['speaking.v2.question-grading'].maxBodyBytes;
      }
    },
  ]);
  Reflect.apply(instance.register.bind(instance), instance, [
    multipart,
    {
      limits: MULTIPART_LIMITS,
      throwFileSizeLimit: true,
    },
  ]);
}
