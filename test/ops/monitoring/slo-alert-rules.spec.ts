import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { operationEntries } from '@/catalog/operations/operation-id';
import { publicRouteEntries, publicRouteFamily } from '@/catalog/public-routes';

interface Matcher {
  readonly label: string;
  readonly op: string;
  readonly value: string;
}

const RULES_PATH = resolve(
  __dirname,
  '../../../ops/monitoring/alert.rules.yml',
);
const MATCHER_RE = /([A-Za-z_]\w*)\s*(=~|!~|!=|=)\s*"((?:\\.|[^"\\])*)"/g;

const rules = readFileSync(RULES_PATH, 'utf8')
  .split(/^\s*-\s+(?=alert:|record:)/m)
  .slice(1)
  .map((chunk) => {
    const body = (chunk.split(/^\s*annotations:/m)[0] ?? '').replace(
      /^\s*#.*$/gm,
      '',
    );
    const [, kind = '', name = ''] =
      /^(alert|record):\s*(\S+)/.exec(body) ?? [];
    const provider = /^\s*provider:\s*(\S+)/m.exec(body)?.[1];
    const selectors = [...body.matchAll(/\{([^{}]*)\}/g)].map(
      ([, inner = '']) =>
        [...inner.matchAll(MATCHER_RE)].map(
          ([, label = '', op = '', raw = '']) => ({
            label,
            op,
            value: JSON.parse(`"${raw}"`) as string,
          }),
        ),
    );
    return { kind, name, provider, selectors };
  });

const catalog = operationEntries();
const gradingJobRouteIds = publicRouteEntries()
  .filter(([routeId]) => publicRouteFamily(routeId) === 'speaking.gradingJobs')
  .map(([routeId]) => routeId);

function matchesOperation(
  operation: string,
  selector: readonly Matcher[],
): boolean {
  const opMatchers = selector.filter(
    (matcher) => matcher.label === 'operation',
  );
  return (
    opMatchers.length > 0 &&
    opMatchers.every(({ op, value }) =>
      op === '='
        ? operation === value
        : op === '!='
          ? operation !== value
          : op === '=~'
            ? new RegExp(`^(?:${value})$`).test(operation)
            : !new RegExp(`^(?:${value})$`).test(operation),
    )
  );
}

const operationSelectors = (
  predicate: (rule: (typeof rules)[number]) => boolean,
) =>
  rules
    .filter(predicate)
    .flatMap((rule) => rule.selectors)
    .filter((selector) =>
      selector.some((matcher) => matcher.label === 'operation'),
    );

describe('SLO alert rule selectors', () => {
  it('matches every catalog operation only under its own provider selectors', () => {
    const writing = operationSelectors(
      (rule) => rule.kind === 'alert' && rule.provider === 'ai-writing',
    );
    const speaking = operationSelectors(
      (rule) => rule.kind === 'alert' && rule.provider === 'ai-speaking',
    );
    const recording = operationSelectors(
      (rule) =>
        rule.kind === 'record' &&
        rule.name.startsWith('aihub:ai_service:') &&
        !rule.name.startsWith('aihub:ai_service:slow_requests:'),
    );

    expect(writing.length).toBeGreaterThan(0);
    expect(speaking.length).toBeGreaterThan(0);
    expect(recording.length).toBeGreaterThan(0);

    const mismatches: string[] = [];
    for (const [id, def] of catalog) {
      const [own, other] =
        def.downstream === 'ai-writing'
          ? [writing, speaking]
          : [speaking, writing];
      if (!own.every((selector) => matchesOperation(id, selector))) {
        mismatches.push(`${id} missing from ${def.downstream} alert selectors`);
      }
      if (other.some((selector) => matchesOperation(id, selector))) {
        mismatches.push(`${id} matched other provider alert selectors`);
      }
      if (!recording.every((selector) => matchesOperation(id, selector))) {
        mismatches.push(`${id} missing from provider recording rules`);
      }
    }

    expect(mismatches).toEqual([]);
  });

  it('excludes speaking.gradingJobs routes from every provider selector', () => {
    const all = operationSelectors(
      (rule) =>
        (rule.kind === 'alert' &&
          (rule.provider === 'ai-writing' ||
            rule.provider === 'ai-speaking')) ||
        (rule.kind === 'record' && rule.name.startsWith('aihub:ai_service:')),
    );

    expect(gradingJobRouteIds.length).toBeGreaterThan(0);
    expect(
      gradingJobRouteIds.filter((routeId) =>
        all.some((selector) => matchesOperation(routeId, selector)),
      ),
    ).toEqual([]);
  });

  it('assigns each catalog operation to the latency bound matching its deadline', () => {
    const slowRules = rules.filter(
      (rule) =>
        rule.kind === 'record' &&
        rule.name.startsWith('aihub:ai_service:slow_requests:'),
    );
    expect(slowRules.length).toBeGreaterThan(0);

    const mismatches: string[] = [];
    for (const rule of slowRules) {
      const boundSelectors = rule.selectors.filter((selector) =>
        selector.some(
          (matcher) => matcher.label === 'le' && matcher.op === '=',
        ),
      );
      for (const [id, def] of catalog) {
        const expected = def.timeoutMs > 60_000 ? 90 : 30;
        const matchedBounds = boundSelectors
          .filter((selector) => matchesOperation(id, selector))
          .map((selector) =>
            Number(
              selector.find(
                (matcher) => matcher.label === 'le' && matcher.op === '=',
              )?.value,
            ),
          );
        if (matchedBounds.length !== 1 || matchedBounds[0] !== expected) {
          mismatches.push(
            `${rule.name}: ${id} (timeoutMs=${def.timeoutMs}) matched [${matchedBounds.join(', ')}], expected [${expected}]`,
          );
        }
      }
    }

    expect(mismatches).toEqual([]);
  });

  it('writes every le matcher with a decimal point instead of a bare integer', () => {
    const integerBounds = rules.flatMap((rule) =>
      rule.selectors.flatMap((selector) =>
        selector
          .filter(
            (matcher) =>
              matcher.label === 'le' && /^-?\d+$/.test(matcher.value),
          )
          .map((matcher) => `${rule.name}: le${matcher.op}"${matcher.value}"`),
      ),
    );

    expect(integerBounds).toEqual([]);
  });
});
