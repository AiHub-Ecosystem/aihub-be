import type { Readable } from 'node:stream';

import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import { Controller, Get, Inject, Query, Req, Res } from '@nestjs/common';
import type { Static } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';

import { getRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import { WritingEmbedEntryQuerySchema } from '@/contracts/writing/v2/exercises';
import { resolveAihubEnvironment } from '@/modules/identity/public/request-environment';
import {
  REQUEST_ENVIRONMENT_CONFIG,
  type RequestEnvironmentConfig,
} from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import {
  WRITING_EMBED_BUNDLE_STORAGE,
  type WritingEmbedBundleStoragePort,
} from '@/modules/writing/grading/application/writing-embed-bundle.port';
import {
  WRITING_EMBED_CONFIG_REPOSITORY,
  type WritingEmbedConfigRepositoryPort,
  isValidWritingEmbedOrigin,
} from '@/modules/writing/grading/application/writing-embed-config.port';

export const WRITING_EMBED_ENTRY_PATH = '/embed/writing-micro/v1';
export const WRITING_EMBED_WILDCARD_PATH = `${WRITING_EMBED_ENTRY_PATH}/*`;

type WritingEmbedEntryQuery = Static<typeof WritingEmbedEntryQuerySchema>;

const EMBED_DENY_CSP = "frame-ancestors 'none'";
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};

function contentTypeFor(key: string, stored: string | undefined): string {
  const dot = key.lastIndexOf('.');
  return (
    (dot >= 0 ? CONTENT_TYPES[key.slice(dot)] : undefined) ??
    stored ??
    'application/octet-stream'
  );
}

function toReplyBody(body: Uint8Array | Readable): Buffer | Readable {
  if (body instanceof Uint8Array && !Buffer.isBuffer(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  return body;
}

export function writingEmbedBundleKeyFromPath(
  pathname: string,
): string | undefined {
  const key = pathname
    .replace(`${WRITING_EMBED_ENTRY_PATH}/`, '')
    .replace(/^\/+|\/+$/g, '');
  if (key.length === 0) return undefined;
  const decoded = key.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  return decoded.some(
    (segment) =>
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\'),
  )
    ? undefined
    : decoded.join('/');
}

/**
 * The embed entry and bundle files (#2412, ADR-0254 decisions 26-29). The
 * entry is served only when the `parent` query value exactly matches an
 * allowlisted origin of the named configuration in the request's
 * environment; every other case is the same indistinguishable 404. Bundle
 * files themselves are public code and stream without that check.
 */
@Controller()
export class WritingEmbedController {
  constructor(
    @Inject(WRITING_EMBED_CONFIG_REPOSITORY)
    private readonly embedConfigs: WritingEmbedConfigRepositoryPort,
    @Inject(WRITING_EMBED_BUNDLE_STORAGE)
    private readonly bundle: WritingEmbedBundleStoragePort,
    @Inject(REQUEST_ENVIRONMENT_CONFIG)
    private readonly config: RequestEnvironmentConfig,
    @Inject(WritingEmbedSessions)
    private readonly sessions: WritingEmbedSessions,
  ) {}

  @Get(WRITING_EMBED_ENTRY_PATH.slice(1))
  async entry(
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
    @Query() query: unknown,
  ): Promise<void> {
    let parsed: WritingEmbedEntryQuery;
    try {
      parsed = parseRequestQuery(WritingEmbedEntryQuerySchema, query);
    } catch {
      this.deny(reply);
      return;
    }
    await this.serveEntry(request, reply, parsed);
  }

  private async serveEntry(
    request: AuthenticatedRequest,
    reply: FastifyReply,
    parsed: WritingEmbedEntryQuery,
  ): Promise<void> {
    const embedId = parsed.e;
    const parent = parsed.parent;
    const environment = this.environmentOf(request);
    const embedConfig =
      embedId === undefined
        ? undefined
        : await this.embedConfigs.findByEmbedId(embedId);
    if (
      environment === undefined ||
      embedConfig === undefined ||
      embedConfig.environment !== environment ||
      parent === undefined ||
      !isValidWritingEmbedOrigin(parent, environment) ||
      !embedConfig.origins.includes(parent)
    ) {
      this.deny(reply);
      return;
    }
    const signal = getRequestLifecycle(request.raw)?.signal;
    const object = await this.bundle.open(
      'index.html',
      signal ?? new AbortController().signal,
    );
    if (object === undefined) {
      this.deny(reply);
      return;
    }
    const sessionMode = parsed.mode === 'session' && this.sessions.isEnabled();
    reply
      .status(200)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header(
        'Content-Security-Policy',
        `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src ${sessionMode ? "'self'" : "'none'"}; frame-ancestors ${parent}; base-uri 'none'; form-action 'none'`,
      )
      .header(
        'Cache-Control',
        sessionMode ? 'no-store, no-transform' : 'no-store',
      )
      .send(toReplyBody(object.body));
  }

  @Get(WRITING_EMBED_WILDCARD_PATH.slice(1))
  async asset(
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const rawPath = request.raw.url?.split('?')[0] ?? '';
    const key = writingEmbedBundleKeyFromPath(rawPath);
    if (key === undefined) {
      // The documented entry URL ends in a slash; that path lands here with
      // an empty key, so serve the entry instead of denying it.
      let parsed: WritingEmbedEntryQuery;
      try {
        parsed = parseRequestQuery(WritingEmbedEntryQuerySchema, request.query);
      } catch {
        this.deny(reply);
        return;
      }
      await this.serveEntry(request, reply, parsed);
      return;
    }
    const signal = getRequestLifecycle(request.raw)?.signal;
    const object = await this.bundle.open(
      key,
      signal ?? new AbortController().signal,
    );
    if (object === undefined) {
      this.deny(reply);
      return;
    }
    reply
      .status(200)
      .header('Content-Type', contentTypeFor(key, object.contentType))
      .header('Cache-Control', IMMUTABLE_CACHE)
      .send(toReplyBody(object.body));
  }

  private environmentOf(
    request: AuthenticatedRequest,
  ): 'production' | 'sandbox' | undefined {
    try {
      const environment = resolveAihubEnvironment(request, this.config);
      return environment === AIHUB_ENVIRONMENT.production ||
        environment === AIHUB_ENVIRONMENT.sandbox
        ? environment
        : undefined;
    } catch {
      return undefined;
    }
  }

  private deny(reply: FastifyReply): void {
    reply
      .status(404)
      .header('Content-Security-Policy', EMBED_DENY_CSP)
      .header('Cache-Control', 'no-store')
      .send('');
  }
}
