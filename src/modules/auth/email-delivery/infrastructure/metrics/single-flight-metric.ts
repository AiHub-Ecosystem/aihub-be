/**
 * Single-flight collect plumbing shared by the email delivery gauges
 * (duplication register N11): one in-flight sample at a time, a sample
 * whose source was replaced mid-flight is discarded, failures reset the
 * gauges, and clearing the source resets them too.
 */
export interface SingleFlightMetric<T> {
  readonly collect: () => Promise<void> | undefined;
  readonly setSource: (source: (() => Promise<T>) | undefined) => void;
}

export function createSingleFlightMetric<T>(options: {
  readonly prepare?: () => void;
  readonly collectSample: (sample: T) => void;
  readonly reset: () => void;
}): SingleFlightMetric<T> {
  let source: (() => Promise<T>) | undefined;
  let pending: Promise<void> | undefined;
  const collect = (): Promise<void> | undefined => {
    const currentSource = source;
    if (currentSource === undefined) return;
    pending ??= (async () => {
      try {
        options.prepare?.();
        const sample = await currentSource();
        if (source !== currentSource) return;
        options.collectSample(sample);
      } catch {
        options.reset();
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  };
  const setSource = (nextSource: (() => Promise<T>) | undefined): void => {
    source = nextSource;
    if (source === undefined) options.reset();
  };
  return { collect, setSource };
}
