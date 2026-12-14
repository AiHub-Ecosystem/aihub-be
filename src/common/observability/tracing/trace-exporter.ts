import { internalError } from '@/common/errors/app-error';
import { Logger } from '@nestjs/common';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

import { recordTraceExportFailure } from './trace-export-metrics';

const logger = new Logger('OpenTelemetry');

export function withTraceExportSignals(exporter: SpanExporter): SpanExporter {
  let outageLogged = false;

  return {
    export(spans: ReadableSpan[], callback) {
      const callbackState = { called: false };
      const finish = (result: Parameters<typeof callback>[0]): void => {
        if (callbackState.called) return;
        callbackState.called = true;

        if (result.code === ExportResultCode.SUCCESS) {
          outageLogged = false;
        } else {
          recordTraceExportFailure(spans.length);
          if (!outageLogged) {
            logger.warn({ event: 'otlp_trace_export_failed' });
            outageLogged = true;
          }
        }

        callback(result);
      };

      try {
        exporter.export(spans, finish);
      } catch (cause) {
        // The exporter may call back synchronously and then throw; that second
        // error is dropped because the result was already reported once.
        if (callbackState.called) return;
        finish({
          code: ExportResultCode.FAILED,
          error:
            cause instanceof Error
              ? cause
              : internalError('OTLP trace export failed'),
        });
      }
    },
    forceFlush: async () => exporter.forceFlush?.() ?? Promise.resolve(),
    shutdown: async () => exporter.shutdown(),
  };
}
