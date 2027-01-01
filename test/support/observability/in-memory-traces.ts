import { type Tracer, trace } from '@opentelemetry/api';

import { gradedOperations } from '@/catalog/operations/operation-catalog';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';

export interface InMemoryTraces {
  readonly tracer: Tracer;
  readonly spans: () => Promise<readonly ReadableSpan[]>;
  readonly reset: () => void;
  readonly shutdown: () => Promise<void>;
}

export function startInMemoryTraces(): InMemoryTraces {
  const exporter = new InMemorySpanExporter();
  // The 3.x processor exports an ended span asynchronously.
  const processor = new SimpleSpanProcessor({ exporter });
  const sdk = new NodeSDK({
    spanProcessors: [processor],
    instrumentations: [],
  });
  sdk.start();

  return {
    tracer: trace.getTracer('aihub.request.test'),
    spans: async () => {
      await processor.forceFlush();
      return exporter.getFinishedSpans();
    },
    reset: () => exporter.reset(),
    shutdown: async () => {
      await sdk.shutdown();
    },
  };
}

const GRADED_STAGE_ATTRIBUTE_KEYS = new Set([
  'aihub.operation',
  'aihub.writing_hook',
  'aihub.speaking_stage',
]);

export function expectBoundedGradedStageAttributes(
  spans: readonly ReadableSpan[],
  traceId: string | undefined,
): void {
  for (const span of spans.filter((span) => span.name.startsWith('graded.'))) {
    expect(span.spanContext().traceId).toBe(traceId);
    const entries = Object.entries(span.attributes);
    expect(entries.every(([key]) => GRADED_STAGE_ATTRIBUTE_KEYS.has(key))).toBe(
      true,
    );
    expect(
      entries
        .filter(([key]) => key === 'aihub.operation')
        .every(([, value]) => gradedOperations().some((id) => id === value)),
    ).toBe(true);
  }
}
