import type { NodeOptions } from '@sentry/node';

import {
  type SentryUnexpectedFaultCapture,
  type SentryUnexpectedFaultCaptureOptions,
  createSentryUnexpectedFaultCapture,
} from './sentry-unexpected-fault-capture';
import type { UnexpectedFaultInput } from './unexpected-fault-capture.port';

const FAKE_DSN =
  'https://0123456789abcdef0123456789abcdef@o0.ingest.sentry.io/0';
const REVISION = 'a'.repeat(40);

function recordingTransport(sent: string[]): NodeOptions['transport'] {
  return () => ({
    send: async (request: unknown) => {
      sent.push(JSON.stringify(request));
      return { statusCode: 200 };
    },
    flush: async (): Promise<boolean> => true,
  });
}

function markerFault(message: string): Error {
  const localSecret = 'LOCAL_SECRET_MARKER';
  const error = Object.assign(
    new Error(message, { cause: new Error('CAUSE_SECRET_MARKER') }),
    {
      authorizationHeader: 'HEADER_SECRET_MARKER',
      apiKey: 'APIKEY_SECRET_MARKER',
      query: 'QUERY_SECRET_MARKER',
      pathParam: 'PARAM_SECRET_MARKER',
      essayText: 'ESSAY_SECRET_MARKER',
      audioReference: 'AUDIO_SECRET_MARKER',
      endUserId: 'ENDUSER_SECRET_MARKER',
      localSecret,
    },
  );
  error.name = 'MarkerFault';
  return error;
}

function eventPayloads(sent: readonly string[]): unknown[] {
  const payloads: unknown[] = [];
  for (const body of sent) {
    const envelope = JSON.parse(body) as [unknown, unknown[]];
    for (const item of envelope[1]) {
      const [header, payload] = item as [{ readonly type?: string }, unknown];
      if (header.type === 'event') {
        payloads.push(payload);
      }
    }
  }
  return payloads;
}

describe('Sentry unexpected fault capture (#465)', () => {
  let activeCapture: SentryUnexpectedFaultCapture | undefined;

  function createCapture(
    options: SentryUnexpectedFaultCaptureOptions,
  ): SentryUnexpectedFaultCapture {
    activeCapture = createSentryUnexpectedFaultCapture(options);
    return activeCapture;
  }

  afterEach(async () => {
    await activeCapture?.closeUnexpectedFaults();
    activeCapture = undefined;
  });

  async function captureSingleEvent(
    options: SentryUnexpectedFaultCaptureOptions,
    input: UnexpectedFaultInput,
  ): Promise<unknown> {
    const sent: string[] = [];
    const capture = createCapture({
      ...options,
      transport: recordingTransport(sent),
    });
    capture.captureUnexpectedFault(input);
    await capture.flushUnexpectedFaults(1_000);
    const events = eventPayloads(sent);
    expect(events).toHaveLength(1);
    return events[0];
  }

  it('sends only allowlisted fields after the scrub, never private markers', async () => {
    const event = await captureSingleEvent(
      { dsn: FAKE_DSN, environment: 'sandbox', revision: REVISION },
      {
        exception: markerFault('MESSAGE_SECRET_MARKER essay text'),
        requestId: 'req_01J00000000000000000000000',
        routeTemplate: '/v1/writing/task1/grade',
        requestEnvironment: 'sandbox',
      },
    );

    const body = JSON.stringify(event);
    for (const marker of [
      'MESSAGE_SECRET_MARKER',
      'CAUSE_SECRET_MARKER',
      'essay text',
      'HEADER_SECRET_MARKER',
      'APIKEY_SECRET_MARKER',
      'QUERY_SECRET_MARKER',
      'PARAM_SECRET_MARKER',
      'ESSAY_SECRET_MARKER',
      'AUDIO_SECRET_MARKER',
      'ENDUSER_SECRET_MARKER',
      'LOCAL_SECRET_MARKER',
    ]) {
      expect(body).not.toContain(marker);
    }
    expect(body).not.toContain('"vars"');
    expect(body).toContain('MarkerFault');
    expect(body).toContain('"lineno"');
    expect(body).toContain('req_01J00000000000000000000000');
    expect(body).toContain('/v1/writing/task1/grade');
    expect(body).toContain(`aihub-be@${REVISION}`);
  });

  it('uses a short revision as the release when that is all the image carries', async () => {
    const event = await captureSingleEvent(
      { dsn: FAKE_DSN, environment: 'sandbox', revision: 'abc1234' },
      { exception: markerFault('boom') },
    );

    expect(JSON.stringify(event)).toContain('aihub-be@abc1234');
  });

  it('stays inert without a DSN: no send, no process handlers', async () => {
    const sent: string[] = [];
    const capture = createCapture({
      dsn: undefined,
      environment: 'sandbox',
      transport: recordingTransport(sent),
    });
    const before = process.listenerCount('unhandledRejection');

    capture.captureUnexpectedFault({ exception: markerFault('boom') });
    const uninstall = capture.installUnhandledHandlers();

    expect(capture.enabled).toBe(false);
    expect(await capture.flushUnexpectedFaults(1_000)).toBe(true);
    expect(sent).toHaveLength(0);
    expect(process.listenerCount('unhandledRejection')).toBe(before);
    uninstall();
  });

  async function runCaptureHandler(
    invoke: (capture: SentryUnexpectedFaultCapture) => void,
  ): Promise<{ readonly sent: string[]; readonly exitCodes: number[] }> {
    const sent: string[] = [];
    const exitCodes: number[] = [];
    let resolveExit: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const capture = createCapture({
      dsn: FAKE_DSN,
      environment: 'sandbox',
      transport: recordingTransport(sent),
      exitProcess: (code: number): void => {
        exitCodes.push(code);
        resolveExit(code);
      },
    });
    const uninstall = capture.installUnhandledHandlers();
    try {
      invoke(capture);
      await exited;
    } finally {
      uninstall();
    }
    return { sent, exitCodes };
  }

  it('captures an unhandled rejection once, flushes, then exits nonzero', async () => {
    const { sent, exitCodes } = await runCaptureHandler((capture) => {
      capture.handleUnhandledRejection(markerFault('UNHANDLED_SECRET_MARKER'));
    });

    expect(exitCodes).toEqual([1]);
    const events = eventPayloads(sent);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('UNHANDLED_SECRET_MARKER');
    expect(JSON.stringify(events[0])).toContain('MarkerFault');
  });

  it('captures an uncaught exception once, flushes, then exits nonzero', async () => {
    const { sent, exitCodes } = await runCaptureHandler((capture) => {
      capture.handleUncaughtException(markerFault('UNCAUGHT_SECRET_MARKER'));
    });

    expect(exitCodes).toEqual([1]);
    const events = eventPayloads(sent);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('UNCAUGHT_SECRET_MARKER');
    expect(JSON.stringify(events[0])).toContain('MarkerFault');
  });

  it('wraps a non-Error rejection without leaking the rejected value', async () => {
    const { sent, exitCodes } = await runCaptureHandler((capture) => {
      capture.handleUnhandledRejection('REJECTION_SECRET_MARKER');
    });

    expect(exitCodes).toEqual([1]);
    const events = eventPayloads(sent);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('REJECTION_SECRET_MARKER');
  });
});
