import { AppError } from '@/common/errors/app-error';
import type {
  SpeakingMultipartFieldPart,
  SpeakingMultipartFilePart,
  SpeakingMultipartPart,
  SpeakingMultipartSource,
} from '@/modules/speaking/grading/application/speaking-multipart-parser.port';
import { FastifySpeakingMultipartParser } from '@/modules/speaking/grading/presentation/fastify-speaking-multipart.parser';
import {
  speakingMp3Bytes,
  speakingWavBytes,
} from '../../../../../test/support/speaking/audio-fixtures';

const AUDIO_BYTES = speakingWavBytes(1_024);
const MP3_BYTES = speakingMp3Bytes(1_024);
const M4A_BYTES = Buffer.alloc(1_024);
M4A_BYTES.writeUInt32BE(M4A_BYTES.length, 0);
M4A_BYTES.write('ftyp', 4, 'ascii');
M4A_BYTES.write('M4A ', 8, 'ascii');
M4A_BYTES.writeUInt32BE(0, 12);
M4A_BYTES.write('M4A ', 16, 'ascii');
const WEBM_BYTES = Buffer.alloc(1_024);
Buffer.from(
  '1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102',
  'hex',
).copy(WEBM_BYTES);
const OGG_BYTES = Buffer.alloc(1_024);
OGG_BYTES.write('OggS', 0, 'ascii');
OGG_BYTES[5] = 0x02;
OGG_BYTES[26] = 1;
OGG_BYTES[27] = 7;
OGG_BYTES.set([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73], 28);
const HTML_BYTES = Buffer.from(
  '<!doctype html><html><body>not audio</body></html>'.padEnd(1_024, ' '),
);

function m4aBytes(brand: string): Buffer<ArrayBuffer> {
  const bytes = Buffer.alloc(1_024);
  bytes.writeUInt32BE(bytes.length, 0);
  bytes.write('ftyp', 4, 'ascii');
  bytes.write(brand, 8, 'ascii');
  bytes.writeUInt32BE(0, 12);
  bytes.write(brand, 16, 'ascii');
  return bytes;
}

function wavWithRiffSize(riffSize: number): Buffer<ArrayBuffer> {
  const bytes = speakingWavBytes(1_024);
  bytes.writeUInt32LE(riffSize, 4);
  return bytes;
}

function id3PaddedMp3Bytes(
  paddingBytes: number,
  tagBodySize = 10,
): Buffer<ArrayBuffer> {
  const header = Buffer.alloc(10 + tagBodySize + paddingBytes);
  header.write('ID3', 0, 'ascii');
  header[3] = 3;
  header[6] = (tagBodySize >> 21) & 0x7f;
  header[7] = (tagBodySize >> 14) & 0x7f;
  header[8] = (tagBodySize >> 7) & 0x7f;
  header[9] = tagBodySize & 0x7f;
  return Buffer.concat([header, MP3_BYTES]);
}

function audioPart(
  overrides: Partial<Omit<SpeakingMultipartFilePart, 'type' | 'bytes'>> & {
    readonly bytes?: Uint8Array;
  } = {},
): SpeakingMultipartFilePart {
  const { bytes = AUDIO_BYTES, ...rest } = overrides;
  return {
    type: 'file',
    fieldname: 'audio',
    filename: 'answer.wav',
    contentType: 'audio/wav',
    truncated: () => false,
    ...rest,
    bytes: (async function* streamBytes() {
      yield bytes;
    })(),
  };
}

function fieldPart(
  fieldname: string,
  value: unknown,
  overrides: Partial<
    Omit<SpeakingMultipartFieldPart, 'type' | 'fieldname' | 'value'>
  > = {},
): SpeakingMultipartFieldPart {
  return { type: 'field', fieldname, value, truncated: false, ...overrides };
}

/**
 * A source that hands the parser the parts it is given, in the order it is
 * given them. Nothing here speaks the multipart wire format, which is what lets
 * each rejection be produced by exactly one wrong input.
 */
function sourceOf(
  parts: readonly SpeakingMultipartPart[],
  onPartsError?: () => unknown,
): SpeakingMultipartSource {
  return {
    parts: (): AsyncIterableIterator<SpeakingMultipartPart> => {
      if (onPartsError !== undefined) {
        throw onPartsError();
      }
      return (async function* emit() {
        for (const part of parts) {
          yield part;
        }
      })();
    },
    abort: (): void => undefined,
  };
}

function neverAborted(): AbortSignal {
  return new AbortController().signal;
}

function parser(): FastifySpeakingMultipartParser {
  return new FastifySpeakingMultipartParser();
}

describe('FastifySpeakingMultipartParser accepted body', () => {
  it('reads the audio file and the declared fields', async () => {
    const input = await parser().parse(
      sourceOf([
        fieldPart('part', '2'),
        fieldPart('question_id', 'q_42'),
        audioPart(),
      ]),
      neverAborted(),
    );

    expect(input).toMatchObject({
      audio: { filename: 'answer.wav', contentType: 'audio/wav' },
      part: 2,
      questionId: 'q_42',
      testType: 'Practice',
    });
    expect(input.audio.blob.size).toBe(AUDIO_BYTES.length);
    expect(Buffer.from(await input.audio.blob.arrayBuffer())).toEqual(
      Buffer.from(AUDIO_BYTES),
    );
  });

  it('accepts the fields in any order, including after the audio file', async () => {
    const input = await parser().parse(
      sourceOf([
        audioPart(),
        fieldPart('part', '1'),
        fieldPart('question_id', 'q_1'),
      ]),
      neverAborted(),
    );

    expect(input.part).toBe(1);
  });

  it.each([
    ['wav', 'answer.wav', AUDIO_BYTES],
    ['wav (size 0)', 'answer.wav', wavWithRiffSize(0)],
    ['wav (size 0xffffffff)', 'answer.wav', wavWithRiffSize(0xffffffff)],
    ['mp3', 'answer.mp3', MP3_BYTES],
    ['mp3 (ID3 zero padding)', 'answer.mp3', id3PaddedMp3Bytes(64)],
    [
      'mp3 (large ID3 zero padding)',
      'answer.mp3',
      id3PaddedMp3Bytes(64, 4_200),
    ],
    ['m4a', 'answer.m4a', M4A_BYTES],
    ['m4a (isom)', 'answer.m4a', m4aBytes('isom')],
    ['m4a (mp42)', 'answer.m4a', m4aBytes('mp42')],
    ['m4a (iso5)', 'answer.m4a', m4aBytes('iso5')],
    ['webm', 'answer.webm', WEBM_BYTES],
    ['ogg', 'answer.ogg', OGG_BYTES],
  ])(
    'accepts %s bytes independent of the caller MIME value',
    async (_label, filename, bytes) => {
      const input = await parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          audioPart({
            filename,
            contentType: 'application/octet-stream',
            bytes,
          }),
        ]),
        neverAborted(),
      );

      expect(input.audio.filename).toBe(filename);
      expect(input.audio.blob.size).toBe(bytes.length);
    },
  );
});

describe('FastifySpeakingMultipartParser rejection branches', () => {
  it('refuses a body whose field stream fails, which is what a malformed boundary looks like', async () => {
    await expect(
      parser().parse(
        sourceOf([], () => new Error('Unexpected end of multipart stream')),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses a body whose `part` field is missing', async () => {
    await expect(
      parser().parse(
        sourceOf([fieldPart('question_id', 'q_1'), audioPart()]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses an unknown field rather than ignoring it', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          fieldPart('candidate_name', 'someone'),
          audioPart(),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses a field carrying a NUL character', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_\u00001'),
          audioPart(),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses the same field twice rather than letting the last one win', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('part', '2'),
          fieldPart('question_id', 'q_1'),
          audioPart(),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses a field that carries no text', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          fieldPart('transcript', { nested: true }),
          audioPart(),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('reports a truncated field as too large, not as malformed', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          fieldPart('prompt_text', 'x'.repeat(10), { truncated: true }),
          audioPart(),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('reports a truncated audio file as too large', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          audioPart({ truncated: () => true }),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  // The file-size ceiling is enforced by the multipart plugin, which signals it
  // as its own error rather than a truncation flag.
  it("translates the plugin's file-size error into the same too-large answer", async () => {
    await expect(
      parser().parse(
        sourceOf([], () => ({
          code: 'FST_REQ_FILE_TOO_LARGE',
          message: 'request file too large',
        })),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('refuses audio smaller than the contract minimum', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          audioPart({ bytes: speakingWavBytes(99) }),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses an audio field under another name', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          audioPart({ fieldname: 'recording' }),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses a second audio file', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          audioPart(),
          audioPart({ filename: 'again.wav' }),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('refuses an audio format the provider does not accept', async () => {
    await expect(
      parser().parse(
        sourceOf([
          fieldPart('part', '1'),
          fieldPart('question_id', 'q_1'),
          audioPart({ filename: 'answer.flac' }),
        ]),
        neverAborted(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('reports an aborted upload as a retryable timeout rather than a bad request', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      parser().parse(
        sourceOf([fieldPart('part', '1'), audioPart()]),
        controller.signal,
      ),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_TIMEOUT',
      retryable: true,
    });
  });
});

describe('FastifySpeakingMultipartParser rejection diagnostics (#2014)', () => {
  async function rejectionOf(
    parts: readonly SpeakingMultipartPart[],
    options: Readonly<{
      authenticated?: boolean;
      onPartsError?: () => unknown;
      parseQuestionV2?: boolean;
    }> = {},
  ): Promise<Record<string, unknown>> {
    const instance = parser();
    const method =
      options.parseQuestionV2 === true
        ? instance.parseQuestionV2.bind(instance)
        : instance.parse.bind(instance);
    try {
      await method(
        sourceOf(parts, options.onPartsError),
        neverAborted(),
        options.authenticated ?? false,
      );
    } catch (error) {
      if (error instanceof AppError) {
        return error as unknown as Record<string, unknown>;
      }
      throw error;
    }
    throw new Error('Expected the parser to reject');
  }

  const validFields = [fieldPart('part', '1'), fieldPart('question_id', 'q_1')];

  it('rejects malformed audio with a fixed diagnostic and no caller filename', async () => {
    const filename = 'caller-controlled-secret.wav';
    const rejection = await rejectionOf(
      [...validFields, audioPart({ filename, bytes: Buffer.alloc(1_024, 1) })],
      { authenticated: true },
    );

    expect(rejection['code']).toBe('INVALID_REQUEST');
    expect(rejection['diagnostic']).toBe('multipart:audio-content');
    expect(rejection['details']).toEqual({
      '/audio': 'Audio content does not match its file extension',
    });
    expect(JSON.stringify(rejection)).not.toContain(filename);
  });

  it.each([
    [
      'an unknown field',
      'multipart:unknown-field',
      [...validFields, fieldPart('candidate_name', 'someone'), audioPart()],
    ],
    [
      'unstorable text',
      'multipart:unstorable-field',
      [
        fieldPart('part', '1'),
        fieldPart('question_id', 'q_\u00001'),
        audioPart(),
      ],
    ],
    [
      'a duplicate field',
      'multipart:duplicate-field',
      [
        fieldPart('part', '1'),
        fieldPart('part', '2'),
        fieldPart('question_id', 'q_1'),
        audioPart(),
      ],
    ],
    [
      'a non-text field',
      'multipart:non-text-field',
      [...validFields, fieldPart('transcript', { nested: true }), audioPart()],
    ],
    [
      'a schema mismatch',
      'multipart:schema:/part',
      [fieldPart('question_id', 'q_1'), audioPart()],
    ],
    [
      'a second file part',
      'multipart:audio-field',
      [...validFields, audioPart(), audioPart({ filename: 'again.wav' })],
    ],
    [
      'an unsupported extension',
      'multipart:audio-format',
      [...validFields, audioPart({ filename: 'answer.flac' })],
    ],
    [
      'audio bytes that disagree with the extension',
      'multipart:audio-content',
      [
        ...validFields,
        audioPart({ filename: 'caller-supplied.wav', bytes: MP3_BYTES }),
      ],
    ],
    [
      'MP3 bytes named .m4a',
      'multipart:audio-content',
      [
        ...validFields,
        audioPart({ filename: 'caller-supplied.m4a', bytes: MP3_BYTES }),
      ],
    ],
    [
      'HTML bytes named .m4a',
      'multipart:audio-content',
      [
        ...validFields,
        audioPart({ filename: 'caller-supplied.m4a', bytes: HTML_BYTES }),
      ],
    ],
    [
      'audio below the minimum',
      'multipart:audio-too-small',
      [...validFields, audioPart({ bytes: speakingWavBytes(99) })],
    ],
    ['a missing audio file', 'multipart:audio-missing', validFields],
  ])('names %s with its own token', async (_label, token, parts) => {
    const rejection = await rejectionOf(parts);

    expect(rejection['diagnostic']).toBe(token);
    expect(rejection['diagnostic']).toMatch(
      /^multipart:[a-z-]+(:\/[a-z0-9_]+)*$/,
    );
  });

  it('names a framework limit error with its own token', async () => {
    const rejection = await rejectionOf([], {
      onPartsError: () => ({ code: 'FST_FIELDS_LIMIT', message: 'limit' }),
    });

    expect(rejection['diagnostic']).toBe('multipart:fields-limit');
  });

  it('gives every token a fixed shape and no caller-supplied text', async () => {
    const rejection = await rejectionOf([
      ...validFields,
      fieldPart('secret_caller_key', 'secret_caller_value'),
      audioPart(),
    ]);
    const diagnostic = String(rejection['diagnostic']);

    expect(diagnostic).not.toContain('secret_caller_key');
    expect(diagnostic).not.toContain('secret_caller_value');
  });

  it('names the failing schema path in the token, so a wrong value is locatable', async () => {
    const rejection = await rejectionOf([
      fieldPart('part', '1'),
      fieldPart('question_id', 'q_1'),
      fieldPart('test_type', 'practice'),
      audioPart(),
    ]);

    expect(rejection['diagnostic']).toBe('multipart:schema:/test_type');
  });

  it('names the refused field back only to an authenticated caller', async () => {
    const parts = [
      ...validFields,
      fieldPart('candidate_name', 'someone'),
      audioPart(),
    ];

    const authenticated = await rejectionOf(parts, { authenticated: true });
    expect(authenticated['details']).toEqual({
      '/candidate_name': 'Unexpected property',
    });

    const anonymous = await rejectionOf(parts);
    expect(anonymous['details']).toBeUndefined();
  });

  it('reports a bad v2 question body against the v2 schema', async () => {
    const rejection = await rejectionOf(
      [fieldPart('part', '4'), fieldPart('question_id', 'q_1'), audioPart()],
      { parseQuestionV2: true, authenticated: true },
    );

    expect(rejection['diagnostic']).toBe('multipart:schema:/part');
    expect(Object.keys(rejection['details'] as object)).toEqual(['/part']);
  });
});
