import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { fetch as undiciFetch } from 'undici/index.js';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';

const DEFAULT_TIMEOUT_MS = 10_000;

export class LegacyContentTransport {
  readonly baseUrl: string;
  private readonly fetchFn: typeof undiciFetch;
  private readonly internalKeyHeader: Readonly<Record<string, string>>;

  constructor(
    baseUrl: string,
    fetchFn: typeof undiciFetch = undiciFetch,
    internalKey?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/u, '');
    this.fetchFn = fetchFn;
    this.internalKeyHeader =
      internalKey === undefined ? {} : { 'X-Internal-Key': internalKey };
  }

  assertValid(schema: TSchema, value: unknown, resource: string): void {
    if (!Value.Check(schema, value)) {
      throw new AppError({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        message: `Constructed ${resource} violates contract schema`,
        retryable: false,
      });
    }
  }

  async fetchJson<T>(
    url: string,
    resource: string,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<T> {
    const body = await this.fetchBody(url, headers);
    try {
      return JSON.parse(body) as T;
    } catch (error) {
      throw new AppError({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        message: `Legacy backend returned invalid ${resource} JSON`,
        retryable: false,
        cause: error,
      });
    }
  }

  private async fetchBody(
    url: string,
    headers: Readonly<Record<string, string>>,
  ): Promise<string> {
    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...headers,
          ...this.internalKeyHeader,
        },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError({
          code:
            response.status >= 500
              ? 'AI_SERVICE_UNAVAILABLE'
              : 'AI_SERVICE_ERROR',
          message: `Legacy backend returned status ${response.status}`,
          retryable: response.status >= 500,
          downstreamStatus: response.status,
        });
      }

      return await response.text();
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      const isTimeout =
        isRecord(error) &&
        (error['name'] === 'TimeoutError' || error['name'] === 'AbortError');

      throw new AppError({
        code: isTimeout ? 'AI_SERVICE_TIMEOUT' : 'AI_SERVICE_UNAVAILABLE',
        message: isTimeout
          ? 'Legacy backend request timed out'
          : 'Legacy backend connection failed',
        retryable: true,
        cause: error,
      });
    }
  }
}
