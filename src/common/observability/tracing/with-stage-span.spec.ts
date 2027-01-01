import { type Span, SpanStatusCode, context, trace } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { startInMemoryTraces } from '../../../../test/support/observability/in-memory-traces';
import { withStageSpan } from './with-stage-span';

describe('withStageSpan', () => {
  const traces = startInMemoryTraces();

  afterAll(() => traces.shutdown());

  beforeEach(() => traces.reset());

  async function insideRoot<T>(work: (root: Span) => Promise<T>): Promise<T> {
    const root = traces.tracer.startSpan('POST /v1/test');
    try {
      return await context.with(trace.setSpan(context.active(), root), () =>
        work(root),
      );
    } finally {
      root.end();
      await traces.spans();
    }
  }

  it('nests child I/O spans under the stage and keeps the root trace context', async () => {
    const result = await insideRoot(async () =>
      withStageSpan(
        'graded.dispatch',
        { 'aihub.operation': 'writing.v2.task1.grade' },
        async () => {
          trace.getTracer('aihub.request').startSpan('pg.query:SELECT').end();
          return 'ok';
        },
      ),
    );

    expect(result).toBe('ok');
    const spans = await traces.spans();
    const stage = spans.find((span) => span.name === 'graded.dispatch');
    const io = spans.find((span) => span.name === 'pg.query:SELECT');
    expect(stage?.parentSpanContext?.spanId).toBe(rootSpanId(spans));
    expect(io?.parentSpanContext?.spanId).toBe(stage?.spanContext().spanId);
    expect(io?.spanContext().traceId).toBe(rootTraceId(spans));
    expect(stage?.startTime[0]).toBeLessThanOrEqual(stage?.endTime[0] ?? 0);
    expect(stage?.attributes).toEqual({
      'aihub.operation': 'writing.v2.task1.grade',
    });
  });

  it('marks errors without recording the thrown message in span attributes', async () => {
    await expect(
      insideRoot(() =>
        withStageSpan(
          'graded.dispatch',
          { 'aihub.operation': 'x' },
          async () => {
            throw new Error('essay text must never enter a trace');
          },
        ),
      ),
    ).rejects.toThrow('essay text must never enter a trace');

    const spans = await traces.spans();
    const stage = spans.find((span) => span.name === 'graded.dispatch');
    expect(stage?.status.code).toBe(SpanStatusCode.ERROR);
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain(
      'essay text',
    );
  });
});

function rootSpanId(spans: readonly ReadableSpan[]): string | undefined {
  return spans.find((span) => span.name === 'POST /v1/test')?.spanContext()
    .spanId;
}

function rootTraceId(spans: readonly ReadableSpan[]): string | undefined {
  return spans.find((span) => span.name === 'POST /v1/test')?.spanContext()
    .traceId;
}
