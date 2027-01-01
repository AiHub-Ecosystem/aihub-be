import {
  type Attributes,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';

const TRACER_NAME = 'aihub.request';

/**
 * Runs `work` inside an internal child span of the active request trace.
 * `trace.getTracer` delegates to the SDK started by `open-telemetry.ts` and is
 * a no-op when OTLP tracing is disabled. Callers pass only bounded attributes.
 */
export async function withStageSpan<T>(
  name: string,
  attributes: Attributes,
  work: () => Promise<T> | T,
): Promise<T> {
  return trace
    .getTracer(TRACER_NAME)
    .startActiveSpan(
      name,
      { kind: SpanKind.INTERNAL, attributes },
      async (span) => {
        try {
          return await work();
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally {
          span.end();
        }
      },
    );
}
