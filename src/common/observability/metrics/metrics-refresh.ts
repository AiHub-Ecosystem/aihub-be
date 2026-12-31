const refreshers = new Set<() => void | Promise<void>>();

export function registerMetricsRefresh(
  refresh: () => void | Promise<void>,
): () => void {
  refreshers.add(refresh);
  return () => refreshers.delete(refresh);
}

export async function refreshRegisteredMetrics(): Promise<void> {
  await Promise.all(
    [...refreshers].map(async (refresh) => {
      await Promise.resolve(refresh());
    }),
  );
}
