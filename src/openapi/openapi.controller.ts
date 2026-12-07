import {
  Controller,
  Get,
  Header,
  Headers,
  NotFoundException,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Type } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';

import {
  type PublicApiMajorDef,
  findPublicApiMajor,
  latestPublicApiMajor,
  supportedPublicApiMajors,
} from '@/catalog/majors/public-api-majors';
import { OPENAPI_DOCUMENT_ROUTES } from '@/catalog/public-routes/openapi-document-routes';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  matchesOpenApiEtag,
  openApiDocument,
} from '@/openapi/document/openapi-document';

async function openApiResponse(
  major: PublicApiMajorDef,
  ifNoneMatch: string | undefined,
  reply: FastifyReply,
): Promise<string | undefined> {
  const { body, etag } = await openApiDocument(major);
  reply.type('application/json; charset=utf-8');
  reply.header('ETag', etag);
  reply.header('Vary', 'Accept-Encoding');
  if (matchesOpenApiEtag(ifNoneMatch, etag)) {
    reply.code(304);
    return undefined;
  }
  return body;
}

const VERSIONED_DOCUMENT = /^v([1-9][0-9]*)\.json$/u;

const DOCS_QUERY_SCHEMA = Type.Object(
  {
    version: Type.Optional(
      Type.Union(
        supportedPublicApiMajors().map(({ major }) =>
          Type.Literal(`v${major}`),
        ),
      ),
    ),
  },
  { additionalProperties: false },
);

/** The supported major a `/openapi/vN.json` file name names, if any. */
export function versionedDocumentMajor(
  file: string,
  majors?: readonly PublicApiMajorDef[],
): PublicApiMajorDef | undefined {
  const match = VERSIONED_DOCUMENT.exec(file);
  const major =
    match?.[1] === undefined
      ? undefined
      : findPublicApiMajor(Number(match[1]), majors);
  return major?.status === 'supported' ? major : undefined;
}

export function docsPage(
  version: string,
  majors?: readonly PublicApiMajorDef[],
): string {
  const latest = latestPublicApiMajor(majors).major;
  const options = supportedPublicApiMajors(majors)
    .map(({ major }) => major)
    .sort((left, right) => right - left)
    .map((major) => {
      const value = `v${major}`;
      const selected = value === version ? ' selected' : '';
      const current = major === latest ? ' (current)' : '';
      return `      <option value="${value}"${selected}>${value}${current}</option>`;
    })
    .join('\n');
  return `<!doctype html>
<html>
<head>
  <title>AIHUB API Reference</title>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
</head>
<body>
  <form action="/docs" method="get">
    <label for="api-version">API version</label>
    <select id="api-version" name="version">
${options}
    </select>
    <button type="submit">View</button>
  </form>
  <script id="api-reference" data-url="/openapi/${version}.json"></script>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.83.0" integrity="sha384-Z2Wz4L/5mCSEGTCpHPw3JIN6+eRxpIwq2sE2QfGtP+hmmwcgJKNVK9zBbfnbjlKN" crossorigin="anonymous"></script>
</body>
</html>
`;
}

const DOCS_CONTENT_SECURITY_POLICY =
  "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'sha384-Z2Wz4L/5mCSEGTCpHPw3JIN6+eRxpIwq2sE2QfGtP+hmmwcgJKNVK9zBbfnbjlKN'; style-src 'unsafe-inline'; connect-src 'self'; font-src https://fonts.scalar.com";

/** Complete contracts are available to active AIHUB User Accounts via Bearer token. */
@UseGuards(UserAccessJwtGuard)
@Controller()
export class OpenApiController {
  @Get(OPENAPI_DOCUMENT_ROUTES.latest.path)
  async getSpec(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<string | undefined> {
    return openApiResponse(latestPublicApiMajor(), ifNoneMatch, reply);
  }

  /** Each supported major's contract; a retired major's is no longer served. */
  @Get(OPENAPI_DOCUMENT_ROUTES.versioned.path)
  async getVersionedSpec(
    @Param('document') document: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<string | undefined> {
    const major = versionedDocumentMajor(document);
    if (major === undefined) {
      throw new NotFoundException();
    }
    return openApiResponse(major, ifNoneMatch, reply);
  }

  @Get('docs')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Content-Security-Policy', DOCS_CONTENT_SECURITY_POLICY)
  getDocsPage(@Query() rawQuery: unknown): string {
    const { version = `v${latestPublicApiMajor().major}` } = parseRequestQuery(
      DOCS_QUERY_SCHEMA,
      rawQuery,
    );
    return docsPage(version);
  }
}
