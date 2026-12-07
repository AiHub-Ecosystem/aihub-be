import { getMetrics } from '@/common/observability/metrics/metrics';

/**
 * The value of one sample, or undefined when the series is absent. Prometheus
 * exposition orders labels by name, so the selector is built the same way
 * rather than pattern-matched.
 */
export async function sample(
  name: string,
  labels: Record<string, string> = {},
): Promise<string | undefined> {
  const labelSelector = Object.entries(labels)
    .map(([key, value]) => `${key}="${value}"`)
    .join(',');
  const selector =
    labelSelector.length === 0 ? name : `${name}{${labelSelector}}`;

  const line = (await getMetrics())
    .split('\n')
    .find((candidate) => candidate.trimStart().startsWith(`${selector} `));

  return line?.trimStart().slice(selector.length + 1);
}

export type MetricRange = 'positive' | 'non-negative';

/**
 * Sum of every sample of `name` in the exposition at `metricsUrl`, failing
 * loudly when the observation cannot prove anything (#2332): a non-success
 * response, no sample (HELP/TYPE declarations and unrelated families do not
 * count), a non-finite sample, or a sum outside `range` all throw, naming
 * the metric that could not be observed. When `labels` is given, only
 * samples carrying those labels count, so presence means the expected
 * series itself was observed.
 */
export async function requiredMetricSum(
  metricsUrl: string,
  name: string,
  range: MetricRange,
  labels: Record<string, string> = {},
): Promise<number> {
  const response = await fetch(metricsUrl);
  if (!response.ok) {
    throw new Error(
      `metrics observation ${name} failed: HTTP ${response.status} from ${metricsUrl}`,
    );
  }
  const required = Object.entries(labels);
  const values: number[] = [];
  for (const line of (await response.text()).split('\n')) {
    const parsed = parseSampleLine(line, name);
    if (parsed === undefined) continue;
    if (!required.every(([key, value]) => parsed.labels[key] === value)) {
      continue;
    }
    if (!Number.isFinite(parsed.value)) {
      throw new Error(`metrics observation ${name} has a non-finite sample`);
    }
    values.push(parsed.value);
  }
  if (values.length === 0) {
    throw new Error(`metrics observation ${name} missing: no samples`);
  }
  const sum = values.reduce((total, value) => total + value, 0);
  if (!Number.isFinite(sum) || (range === 'positive' ? sum <= 0 : sum < 0)) {
    throw new Error(
      `metrics observation ${name} out of range: ${range} required, got ${sum}`,
    );
  }
  return sum;
}

/** One exposition sample line for `name`, or undefined for any other line. */
function parseSampleLine(
  line: string,
  name: string,
):
  | { readonly labels: Record<string, string>; readonly value: number }
  | undefined {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(name)) return undefined;
  const rest = trimmed.slice(name.length);
  if (rest.startsWith(' ')) {
    return { labels: {}, value: Number(rest.trim()) };
  }
  if (!rest.startsWith('{')) return undefined;
  const closing = rest.indexOf('}');
  if (closing === -1) return undefined;
  const labels: Record<string, string> = {};
  for (const match of rest
    .slice(1, closing)
    .matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) {
    labels[match[1] as string] = match[2] as string;
  }
  return { labels, value: Number(rest.slice(closing + 1).trim()) };
}
