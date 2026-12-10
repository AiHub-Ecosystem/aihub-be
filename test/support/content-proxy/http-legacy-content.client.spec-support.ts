import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Headers, Response, type fetch as undiciFetch } from 'undici/index.js';

export const BASE_URL = 'https://backend.example.invalid';
export const REQ_ID = 'req_01J00000000000000000000000';

export function fixture(filename: string): string {
  return readFileSync(
    join(process.cwd(), 'test', 'fixtures', 'legacy-backend', filename),
    'utf8',
  );
}

export interface Recorded {
  readonly url: string;
  readonly taskType: string | null;
}

export function stubFetch(
  body: string,
  status = 200,
): { fetchFn: typeof undiciFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchFn: typeof undiciFetch = async (input, init) => {
    calls.push({
      url:
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      taskType: new Headers(init?.headers).get('x-task-type'),
    });
    return new Response(body, { status });
  };
  return { fetchFn, calls };
}
