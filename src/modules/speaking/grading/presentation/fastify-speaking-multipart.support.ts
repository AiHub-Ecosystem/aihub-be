import { Blob } from 'node:buffer';

import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { AppError, timeoutError } from '@/common/errors/app-error';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { containsUnstorableText } from '@/common/http/parsing/unstorable-text';
import { isRecord } from '@/common/is-record';
import {
  type SpeakingGradeInput,
  SpeakingGradeRequestSchema,
} from '@/contracts/speaking/grading';
import type { SpeakingV2QuestionGradeInput } from '@/contracts/speaking/v2/inputs';
import { SpeakingV2QuestionGradeRequestSchema } from '@/contracts/speaking/v2/requests';
import { isSpeakingV2TestType } from '@/contracts/speaking/v2/test-type';
import { SPEAKING_AUDIO_MAX_BYTES } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type { SpeakingMultipartFilePart } from '@/modules/speaking/grading/application/speaking-multipart-parser.port';

export const MULTIPART_LIMITS = {
  fileSize: SPEAKING_AUDIO_MAX_BYTES,
  fieldSize: 64 * 1024,
  files: 1,
  fields: 7,
  parts: 8,
} as const;

export const ALLOWED_EXTENSIONS = new Set(['wav', 'mp3', 'm4a', 'webm', 'ogg']);
const ALLOWED_FIELDS = new Set([
  'part',
  'question_id',
  'prompt_text',
  'test_type',
  'test_code',
  'transcript',
]);

export interface MultipartRegistrableInstance {
  register(...args: never[]): unknown;
  addHook(...args: never[]): unknown;
}

export type Reject = (
  diagnostic: string,
  details?: Readonly<Record<string, unknown>>,
  message?: string,
) => AppError;

/**
 * Fixed tokens naming the multipart branch that refused a request. They reach
 * the operator log, so one must never carry a field name, value, or file name
 * a caller supplied (#2014, #1213).
 */
const FRAMEWORK_TOKENS = new Map<string, string>([
  ['FST_INVALID_MULTIPART_CONTENT_TYPE', 'multipart:not-multipart'],
  ['FST_INVALID_JSON_FIELD_ERROR', 'multipart:field-json'],
  ['FST_MP_PREMATURE_CLOSE', 'multipart:incomplete-body'],
  ['FST_PROTO_VIOLATION', 'multipart:prototype-field'],
  ['FST_FIELDS_LIMIT', 'multipart:fields-limit'],
  ['FST_PARTS_LIMIT', 'multipart:parts-limit'],
  ['FST_FILES_LIMIT', 'multipart:files-limit'],
]);

export function frameworkToken(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const code = error['code'];
  return typeof code === 'string' ? FRAMEWORK_TOKENS.get(code) : undefined;
}

/** The diagnostic is for the log; `details` names the refused field back to an
 * authenticated caller only, the split `parseRequestBody` already makes. */
export function rejectionFor(authenticated: boolean): Reject {
  return (diagnostic, details, message = 'Request failed validation') =>
    new AppError({
      code: 'INVALID_REQUEST',
      message,
      retryable: false,
      ...(authenticated && details !== undefined ? { details } : {}),
      diagnostic,
    });
}

function schemaFailures(
  errors: readonly { readonly path: string; readonly message: string }[],
): {
  readonly diagnostic: string;
  readonly details: Readonly<Record<string, string>>;
} {
  const paths = [
    ...new Set(errors.map((error) => (error.path === '' ? '/' : error.path))),
  ].sort();
  // The parser already refused every unknown field, so a path is one of the
  // schema's own property names. The guard keeps #1213 closed if that changes:
  // anything else falls back to the base token rather than reaching the log.
  const named = paths.every(isSchemaPath);
  return {
    diagnostic: named
      ? `multipart:schema${paths.map((path) => `:${path}`).join('')}`
      : 'multipart:schema',
    details: Object.fromEntries(
      errors.map((error) => [
        error.path === '' ? '/' : error.path,
        error.message,
      ]),
    ),
  };
}

function isSchemaPath(path: string): boolean {
  if (path === '/') {
    return true;
  }
  return (
    path.startsWith('/') &&
    path
      .slice(1)
      .split('/')
      .every((segment) => /^[a-z0-9_]+$/.test(segment))
  );
}

export function payloadTooLarge(): AppError {
  return new AppError({
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body is too large',
    retryable: false,
  });
}

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
}

const AUDIO_HEADER_BYTES = 4_100;

// shortcut: checks container headers, not payload decodability; add a decoder if payload integrity becomes a requirement.
export async function matchesAudioExtension(
  extension: string,
  blob: Blob,
): Promise<boolean> {
  const header = new Uint8Array(
    await blob.slice(0, AUDIO_HEADER_BYTES).arrayBuffer(),
  );

  switch (extension) {
    case 'wav': {
      const riffSize = readUint32Le(header, 4);
      return (
        hasAscii(header, 0, 'RIFF') &&
        hasAscii(header, 8, 'WAVE') &&
        (riffSize === 0 ||
          riffSize === 0xffffffff ||
          (riffSize >= 36 && riffSize + 8 <= blob.size))
      );
    }
    case 'mp3':
      return isMp3(blob, header);
    case 'm4a':
      return (
        hasAscii(header, 4, 'ftyp') &&
        readUint32Be(header, 0) >= 16 &&
        readUint32Be(header, 0) <= blob.size
      );
    case 'webm':
      return (
        hasBytes(header, 0, [0x1a, 0x45, 0xdf, 0xa3]) &&
        findBytes(header, [0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]) >= 0
      );
    case 'ogg':
      return isOggAudio(header);
    default:
      return false;
  }
}

async function isMp3(blob: Blob, header: Uint8Array): Promise<boolean> {
  if (hasAscii(header, 0, 'ID3')) {
    if (
      header.length < 10 ||
      header[3] === undefined ||
      header[3] < 2 ||
      header[3] > 4 ||
      [6, 7, 8, 9].some((index) => ((header[index] ?? 0) & 0x80) !== 0)
    ) {
      return false;
    }
    const tagSize =
      ((header[6] ?? 0) << 21) |
      ((header[7] ?? 0) << 14) |
      ((header[8] ?? 0) << 7) |
      (header[9] ?? 0);
    const frameOffset =
      10 +
      tagSize +
      (header[3] === 4 && ((header[5] ?? 0) & 0x10) !== 0 ? 10 : 0);
    if (frameOffset + 4 > blob.size) return false;
    const windowEnd = Math.min(frameOffset + AUDIO_HEADER_BYTES, blob.size);
    const window =
      windowEnd <= header.length
        ? header.subarray(frameOffset, windowEnd)
        : new Uint8Array(
            await blob.slice(frameOffset, windowEnd).arrayBuffer(),
          );
    return hasMpegFrame(window);
  }

  return hasMpegFrame(header);
}

function hasMpegFrame(bytes: Uint8Array): boolean {
  for (let offset = 0; offset + 4 <= bytes.length; offset += 1) {
    if (hasMpegFrameHeader(bytes, offset)) return true;
  }
  return false;
}

function hasMpegFrameHeader(bytes: Uint8Array, offset: number): boolean {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff) return false;
  const second = bytes[offset + 1] ?? 0;
  const third = bytes[offset + 2] ?? 0;
  const version = (second >> 3) & 0x03;
  const layer = (second >> 1) & 0x03;
  const bitrate = (third >> 4) & 0x0f;
  const sampleRate = (third >> 2) & 0x03;
  return (
    (second & 0xe0) === 0xe0 &&
    version !== 1 &&
    layer !== 0 &&
    bitrate !== 0 &&
    bitrate !== 15 &&
    sampleRate !== 3
  );
}

function isOggAudio(header: Uint8Array): boolean {
  if (
    header.length < 28 ||
    !hasAscii(header, 0, 'OggS') ||
    header[4] !== 0 ||
    ((header[5] ?? 0) & 0x02) === 0
  ) {
    return false;
  }

  const segmentCount = header[26] ?? 0;
  const packetOffset = 27 + segmentCount;
  if (segmentCount === 0 || packetOffset + 8 > header.length) return false;

  return (
    hasAscii(header, packetOffset, 'OpusHead') ||
    hasBytes(
      header,
      packetOffset,
      [0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73],
    ) ||
    hasBytes(header, packetOffset, [0x7f, 0x46, 0x4c, 0x41, 0x43]) ||
    hasAscii(header, packetOffset, 'Speex  ')
  );
}

function hasAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function hasBytes(
  bytes: Uint8Array,
  offset: number,
  expected: readonly number[],
): boolean {
  return (
    offset >= 0 &&
    offset + expected.length <= bytes.length &&
    expected.every((byte, index) => bytes[offset + index] === byte)
  );
}

function findBytes(bytes: Uint8Array, expected: readonly number[]): number {
  for (let offset = 0; offset + expected.length <= bytes.length; offset += 1) {
    if (hasBytes(bytes, offset, expected)) return offset;
  }
  return -1;
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) +
    (bytes[offset + 1] ?? 0) * 0x100 +
    (bytes[offset + 2] ?? 0) * 0x10000 +
    (bytes[offset + 3] ?? 0) * 0x1000000
  );
}

function readUint32Be(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) * 0x1000000 +
    (bytes[offset + 1] ?? 0) * 0x10000 +
    (bytes[offset + 2] ?? 0) * 0x100 +
    (bytes[offset + 3] ?? 0)
  );
}

export function isFileTooLarge(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'FST_REQ_FILE_TOO_LARGE';
}

// The chunks are the stream's own buffers, kept by reference; building the
// Blob is the one copy of the audio the request holds until dispatch (#270).
export async function readAudio(
  part: SpeakingMultipartFilePart,
  signal: AbortSignal,
): Promise<Blob> {
  if (signal.aborted) {
    throw timeoutError();
  }
  const aborted = (): boolean => signal.aborted;

  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for await (const chunk of part.bytes) {
      if (aborted()) {
        throw timeoutError();
      }

      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += bytes.length;
      if (size > SPEAKING_AUDIO_MAX_BYTES) {
        throw payloadTooLarge();
      }
      chunks.push(bytes);
    }

    if (part.truncated()) {
      throw payloadTooLarge();
    }

    return new Blob(chunks);
  } catch (error) {
    if (aborted()) {
      throw timeoutError();
    }
    throw error;
  }
}

function validateFields(
  schema: TSchema,
  boundaryValue: unknown,
  reject: Reject,
): void {
  try {
    parseRequestBody(schema, boundaryValue);
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'INVALID_REQUEST') {
      throw error;
    }
    // Preserve multipart's fixed diagnostics and authenticated field details.
    const failure = schemaFailures([...Value.Errors(schema, boundaryValue)]);
    throw reject(failure.diagnostic, failure.details);
  }
}

export function parseFields(
  fields: ReadonlyMap<string, string>,
  reject: Reject,
): Omit<SpeakingGradeInput, 'audio'> {
  for (const [field, value] of fields) {
    if (!ALLOWED_FIELDS.has(field)) {
      throw reject('multipart:unknown-field', {
        [`/${field}`]: 'Unexpected property',
      });
    }
    if (containsUnstorableText(value)) {
      throw reject('multipart:unstorable-field', {
        [`/${field}`]: 'Unstorable character',
      });
    }
  }

  const part = Number(fields.get('part'));
  const questionId = fields.get('question_id');
  const promptText = fields.get('prompt_text');
  const testType = fields.get('test_type') ?? 'Practice';
  const testCode = fields.get('test_code');
  const transcript = fields.get('transcript');
  const boundaryValue = {
    audio: 'uploaded',
    part,
    question_id: questionId ?? '',
    ...(promptText === undefined ? {} : { prompt_text: promptText }),
    test_type: testType,
    ...(testCode === undefined ? {} : { test_code: testCode }),
    ...(transcript === undefined ? {} : { transcript }),
  };

  validateFields(SpeakingGradeRequestSchema, boundaryValue, reject);

  return {
    part,
    questionId: questionId ?? '',
    ...(promptText === undefined ? {} : { promptText }),
    testType,
    ...(testCode === undefined ? {} : { testCode }),
    ...(transcript === undefined ? {} : { transcript }),
  };
}

const QUESTION_FIELDS_V2 = new Set([
  'part',
  'question_id',
  'prompt_text',
  'test_type',
  'test_code',
  'part_result_id',
]);

export function parseQuestionFieldsV2(
  fields: ReadonlyMap<string, string>,
  reject: Reject,
): Omit<SpeakingV2QuestionGradeInput, 'audio'> {
  for (const [field, value] of fields) {
    if (!QUESTION_FIELDS_V2.has(field)) {
      throw reject('multipart:unknown-field', {
        [`/${field}`]: 'Unexpected property',
      });
    }
    if (containsUnstorableText(value)) {
      throw reject('multipart:unstorable-field', {
        [`/${field}`]: 'Unstorable character',
      });
    }
  }

  const part = Number(fields.get('part'));
  const questionId = fields.get('question_id') ?? '';
  const promptText = fields.get('prompt_text');
  const testType = fields.get('test_type');
  const testCode = fields.get('test_code');
  const partResultId = fields.get('part_result_id');
  const boundaryValue = {
    part,
    question_id: questionId,
    ...(promptText === undefined ? {} : { prompt_text: promptText }),
    ...(testType === undefined ? {} : { test_type: testType }),
    ...(testCode === undefined ? {} : { test_code: testCode }),
    ...(partResultId === undefined ? {} : { part_result_id: partResultId }),
  };

  validateFields(SpeakingV2QuestionGradeRequestSchema, boundaryValue, reject);

  return {
    part,
    questionId,
    ...(promptText === undefined ? {} : { promptText }),
    ...(testType !== undefined && isSpeakingV2TestType(testType)
      ? { testType }
      : {}),
    ...(testCode === undefined ? {} : { testCode }),
    ...(partResultId === undefined ? {} : { partResultId }),
  };
}
