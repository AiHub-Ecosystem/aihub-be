import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';

// The edge must not cut a call before AIHUB answers it. nginx's
// `proxy_read_timeout` and `proxy_send_timeout` come from the exact-match
// or ^~ prefix location for the route, else the `location /` block, else the server block.
// Writing /v2 grading runs 125 seconds, so a missing 135-second block for it
// would hand the customer a bare nginx 504 instead of AI_SERVICE_TIMEOUT
// (ADR-0143 decision 7).
const NGINX_DIR = resolve(process.cwd(), 'ops/nginx');

interface Block {
  readonly header: string;
  readonly directives: ReadonlyMap<string, string>;
  readonly allDirectives: ReadonlyMap<string, readonly string[]>;
  readonly children: readonly Block[];
}

function parseBlocks(text: string): Block[] {
  const root: {
    header: string;
    directives: Map<string, string>;
    allDirectives: Map<string, string[]>;
    children: Block[];
  } = {
    header: '',
    directives: new Map(),
    allDirectives: new Map(),
    children: [],
  };
  const stack = [root];
  const cleaned = text.replace(/#[^\n]*/g, '');
  // The body group must allow empty segments: adjacent braces (the `}}` of
  // a JSON return body) still open and close blocks.
  for (const token of cleaned.matchAll(/([^{};]*)([{};])/g)) {
    const body = (token[1] ?? '').trim();
    const end = token[2];
    const top = stack[stack.length - 1];
    if (top === undefined) throw new Error('unbalanced braces');
    if (end === '{') {
      const block = {
        header: body,
        directives: new Map<string, string>(),
        allDirectives: new Map<string, string[]>(),
        children: [] as Block[],
      };
      top.children.push(block);
      stack.push(block);
    } else if (end === '}') {
      stack.pop();
    } else if (body.length > 0) {
      const [name = '', ...rest] = body.split(/\s+/);
      const value = rest.join(' ');
      if (!top.directives.has(name)) top.directives.set(name, value);
      const list = top.allDirectives.get(name);
      if (list === undefined) top.allDirectives.set(name, [value]);
      else list.push(value);
    }
  }
  return root.children;
}

function seconds(value: string | undefined): number | undefined {
  const match = /^(\d+)s$/.exec(value ?? '');
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function servers(): Block[] {
  return readdirSync(NGINX_DIR)
    .filter((name) => name.endsWith('.conf'))
    .flatMap((name) =>
      parseBlocks(readFileSync(join(NGINX_DIR, name), 'utf8')).filter(
        (block) => block.header === 'server',
      ),
    )
    .filter((server) =>
      server.children.some(
        (child) =>
          child.header === 'location /' && child.directives.has('proxy_pass'),
      ),
    );
}

function effectiveTimeoutSeconds(
  server: Block,
  path: string,
  directive: 'proxy_read_timeout' | 'proxy_send_timeout',
): number | undefined {
  const exact = server.children.find(
    (child) => child.header === `location = ${path}`,
  );
  const prefix = server.children
    .filter((child) => child.header.startsWith('location ^~ '))
    .sort((a, b) => b.header.length - a.header.length)
    .find((child) =>
      path.startsWith(child.header.slice('location ^~ '.length)),
    );
  const location = exact ?? prefix;
  const fallback = server.children.find(
    (child) => child.header === 'location /',
  );
  return seconds(
    location?.directives.get(directive) ??
      (location === undefined
        ? fallback?.directives.get(directive)
        : undefined) ??
      server.directives.get(directive),
  );
}

describe('nginx edge timeouts', () => {
  const edgeServers = servers();

  it('finds the API and Sandbox servers', () => {
    expect(edgeServers).toHaveLength(2);
  });

  it.each(['client_body_timeout', 'client_header_timeout'] as const)(
    'sets %s explicitly on every edge server',
    (directive) => {
      for (const server of edgeServers) {
        expect(seconds(server.directives.get(directive))).toBe(75);
      }
    },
  );

  it.each(
    Object.entries(OPERATION_CATALOG).flatMap(([id, operation]) =>
      operation.path.includes('{')
        ? []
        : [[id, operation.path, operation.timeoutMs] as const],
    ),
  )(
    'keeps both proxy timeouts above the %s budget on every edge server (%s, %i ms)',
    (_id, path, timeoutMs) => {
      for (const server of edgeServers) {
        for (const directive of [
          'proxy_read_timeout',
          'proxy_send_timeout',
        ] as const) {
          const edge = effectiveTimeoutSeconds(server, path, directive);

          expect(edge).toBeDefined();
          expect((edge ?? 0) * 1_000).toBeGreaterThan(timeoutMs);
        }
      }
    },
  );

  it('gives Writing /v2 routes their operation budgets plus ten seconds', () => {
    for (const server of edgeServers) {
      for (const [path, timeout] of [
        ['/v2/ielts/writing/task1/grade', 135],
        ['/v2/ielts/writing/task2/grade', 135],
        ['/v2/ielts/writing/micro-exercises', 55],
        [
          '/v2/ielts/writing/practice-sessions/11111111-1111-4111-8111-111111111111/micro-exercises',
          55,
        ],
        ['/v2/ielts/writing/long-writing-exercises', 45],
        ['/v2/ielts/writing/micro-exercises/grade', 30],
      ] as const) {
        expect(
          effectiveTimeoutSeconds(server, path, 'proxy_read_timeout'),
        ).toBe(timeout);
        expect(
          effectiveTimeoutSeconds(server, path, 'proxy_send_timeout'),
        ).toBe(timeout);
      }
      expect(
        effectiveTimeoutSeconds(
          server,
          '/v1/ielts/writing/task1/grade',
          'proxy_read_timeout',
        ),
      ).toBe(75);
    }
  });
});

interface ParsedLimitZone {
  readonly key: string;
  readonly name: string;
  readonly rate?: string;
}

function parseLimitZones(
  text: string,
  directive: 'limit_req_zone' | 'limit_conn_zone',
): ParsedLimitZone[] {
  const zones: ParsedLimitZone[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    const match = new RegExp(
      `^${directive}\\s+(\\S+)\\s+zone=([^:\\s]+):\\S+(?:\\s+rate=(\\S+))?;$`,
    ).exec(line);
    if (match !== null) {
      zones.push({
        key: match[1] ?? '',
        name: match[2] ?? '',
        ...(match[3] === undefined ? {} : { rate: match[3] }),
      });
    }
  }
  return zones;
}

function zoneNameFromLimitReq(value: string | undefined): string | undefined {
  return value === undefined ? undefined : /zone=([^\s;]+)/.exec(value)?.[1];
}

function zoneNameFromLimitConn(value: string | undefined): string | undefined {
  return value === undefined ? undefined : value.split(/\s+/)[0];
}

describe('nginx /embed/ edge limits', () => {
  const configs = [
    {
      file: 'aihub-api.conf',
      expectedKey: '$aihub_api_tier$binary_remote_addr',
      expectedGzip: 'off',
      expectedProxyHeaders: undefined,
      expectedLocationTimeout: undefined,
      expectedHttpVersion: undefined,
    },
    {
      file: 'sandbox.conf',
      expectedKey: '$binary_remote_addr',
      expectedGzip: undefined,
      expectedProxyHeaders: [
        'Connection ""',
        'Host $host',
        'X-Forwarded-Host $host',
        'X-Real-IP $remote_addr',
        'X-Forwarded-For $proxy_add_x_forwarded_for',
        'X-Forwarded-Proto $scheme',
      ],
      expectedLocationTimeout: '75s',
      expectedHttpVersion: '1.1',
    },
  ] as const;

  it.each(configs)(
    'isolates /embed/ from the shared request and connection zones in $file',
    ({
      file,
      expectedKey,
      expectedGzip,
      expectedProxyHeaders,
      expectedLocationTimeout,
      expectedHttpVersion,
    }) => {
      const text = readFileSync(join(NGINX_DIR, file), 'utf8');
      const blocks = parseBlocks(text);
      const server = blocks.find(
        (block) =>
          block.header === 'server' &&
          block.children.some(
            (child) =>
              child.header === 'location /' &&
              child.directives.has('proxy_pass'),
          ),
      );
      expect(server).toBeDefined();
      expect(server?.directives.get('limit_req_status')).toBe('429');
      expect(server?.directives.get('limit_conn_status')).toBe('429');
      expect(server?.directives.get('error_page')).toBe(
        '429 = /__aihub/rate-limited',
      );
      expect(server?.allDirectives.get('error_page')).toContain(
        '429 = /__aihub/rate-limited',
      );
      expect(server?.directives.get('client_max_body_size')).toBe('27m');

      const sharedReqZone = zoneNameFromLimitReq(
        server?.directives.get('limit_req'),
      );
      const sharedConnZone = zoneNameFromLimitConn(
        server?.directives.get('limit_conn'),
      );
      const authLocation = server?.children.find(
        (child) => child.header === 'location ^~ /v1/auth/',
      );
      const authReqZone = zoneNameFromLimitReq(
        authLocation?.directives.get('limit_req'),
      );

      const embedLocation = server?.children.find(
        (child) => child.header === 'location ^~ /embed/',
      );
      expect(embedLocation).toBeDefined();

      const embedReqDirective = embedLocation?.directives.get('limit_req');
      const embedConnDirective = embedLocation?.directives.get('limit_conn');
      const embedReqZone = zoneNameFromLimitReq(embedReqDirective);
      const embedConnZone = zoneNameFromLimitConn(embedConnDirective);

      expect(embedReqZone).toBeDefined();
      expect(embedConnZone).toBeDefined();
      expect(embedReqZone).not.toBe(sharedReqZone);
      expect(embedReqZone).not.toBe(authReqZone);
      expect(embedConnZone).not.toBe(sharedConnZone);
      expect(embedReqDirective).toContain('burst=1200 nodelay');
      expect(embedConnDirective).toBe(`${embedConnZone} 400`);

      const reqZoneDef = parseLimitZones(text, 'limit_req_zone').find(
        (zone) => zone.name === embedReqZone,
      );
      const connZoneDef = parseLimitZones(text, 'limit_conn_zone').find(
        (zone) => zone.name === embedConnZone,
      );
      expect(reqZoneDef).toEqual({
        key: expectedKey,
        name: embedReqZone,
        rate: '7200r/m',
      });
      expect(connZoneDef).toEqual({
        key: expectedKey,
        name: embedConnZone,
      });

      // Keep server-level HSTS, error_page, and body limits inherited.
      expect(embedLocation?.allDirectives.get('add_header')).toBeUndefined();
      expect(embedLocation?.allDirectives.get('error_page')).toBeUndefined();
      expect(embedLocation?.directives.get('access_log')).toBeUndefined();
      expect(embedLocation?.directives.get('gzip')).toBe(expectedGzip);
      expect(embedLocation?.directives.get('proxy_read_timeout')).toBe(
        expectedLocationTimeout,
      );
      expect(embedLocation?.directives.get('proxy_send_timeout')).toBe(
        expectedLocationTimeout,
      );
      expect(embedLocation?.directives.get('proxy_http_version')).toBe(
        expectedHttpVersion,
      );
      expect(embedLocation?.allDirectives.get('proxy_set_header')).toEqual(
        expectedProxyHeaders,
      );

      for (const route of Object.values(WRITING_EMBED_SESSION_ROUTES)) {
        const path = route.path.replace(':question_no', '1');
        const timeoutMs = 'timeoutMs' in route ? route.timeoutMs : 0;
        for (const directive of [
          'proxy_read_timeout',
          'proxy_send_timeout',
        ] as const) {
          const edgeSeconds = effectiveTimeoutSeconds(server!, path, directive);
          expect(edgeSeconds).toBe(75);
          expect((edgeSeconds ?? 0) * 1_000).toBeGreaterThan(timeoutMs);
        }
      }
    },
  );

  it('never logs Authorization headers in the access log format', () => {
    const logFormat = readFileSync(
      join(NGINX_DIR, '00-aihub-log-format.conf'),
      'utf8',
    );
    expect(logFormat).not.toMatch(/authorization|\$http_/i);
  });
});
