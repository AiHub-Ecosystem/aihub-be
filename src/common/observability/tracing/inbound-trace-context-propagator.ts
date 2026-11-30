import type {
  Context,
  TextMapGetter,
  TextMapPropagator,
  TextMapSetter,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

const w3cTraceContext = new W3CTraceContextPropagator();

/** Undici spans stay local; AI Service dispatch injects context at its boundary. */
export class InboundTraceContextPropagator implements TextMapPropagator {
  inject(
    _context: Context,
    _carrier: unknown,
    _setter: TextMapSetter<unknown>,
  ): void {}

  extract(
    context: Context,
    carrier: unknown,
    getter: TextMapGetter<unknown>,
  ): Context {
    return w3cTraceContext.extract(context, carrier, getter);
  }

  fields(): string[] {
    return w3cTraceContext.fields();
  }
}

export function createTraceContextHeaders(
  context: Context,
): Record<string, string> {
  const headers: Record<string, string> = {};
  w3cTraceContext.inject(context, headers, {
    set: (carrier: Record<string, string>, key, value) => {
      carrier[key] = value;
    },
  });
  return headers;
}
