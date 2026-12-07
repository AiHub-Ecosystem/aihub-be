import { createHash } from 'node:crypto';

import { supportedPublicApiMajors } from '@/catalog/majors/public-api-majors';
import * as builder from './build-openapi-document';
import { matchesOpenApiEtag, openApiDocument } from './openapi-document';

// #696 requires build counts; real catalog equality is covered over HTTP.
jest.mock('./build-openapi-document', () => ({
  buildOpenApiDocument: jest.fn(),
}));

describe('process-local OpenAPI representations (#696)', () => {
  beforeEach(() => {
    jest.mocked(builder.buildOpenApiDocument).mockReset();
    jest.mocked(builder.buildOpenApiDocument).mockImplementation((major) => ({
      info: { version: major?.contractVersion },
    }));
  });
  afterEach(() => jest.restoreAllMocks());

  it('builds and serializes once per major under concurrent first reads and shares the latest alias', async () => {
    // #696 explicitly requires counting builds/serializations, beyond output equality.
    const build = jest.mocked(builder.buildOpenApiDocument);
    const serialize = jest.spyOn(JSON, 'stringify');
    const majors = supportedPublicApiMajors();
    const batches = await Promise.all(
      majors.map((major) =>
        Promise.all(Array.from({ length: 12 }, () => openApiDocument(major))),
      ),
    );
    for (const [index, major] of majors.entries()) {
      const first = batches[index]?.[0];
      for (const representation of batches[index] ?? []) {
        expect(representation).toBe(first);
      }
      expect(await openApiDocument(major)).toBe(first);
    }
    expect(await openApiDocument()).toBe(batches.at(-1)?.[0]);
    expect(build).toHaveBeenCalledTimes(majors.length);
    expect(
      serialize.mock.calls.filter(([document]) =>
        build.mock.results.some((result) => result.value === document),
      ),
    ).toHaveLength(majors.length);
    serialize.mockRestore();

    for (const [index, major] of majors.entries()) {
      const representation = batches[index]?.[0];
      expect(representation?.body).toBe(
        JSON.stringify({ info: { version: major.contractVersion } }),
      );
      const digest = createHash('sha256')
        .update(representation?.body ?? '')
        .digest('hex');
      expect(representation?.etag).toBe(`W/"${digest}"`);
    }
    expect(batches[0]?.[0]?.etag).not.toBe(batches[1]?.[0]?.etag);
  });

  it('allows a later read to retry a failed initial build', async () => {
    const major = {
      major: 99,
      contractVersion: '99.0.0',
      status: 'supported',
      releasedAt: '2026-11-30',
    } as const;
    jest.mocked(builder.buildOpenApiDocument).mockImplementationOnce(() => {
      throw new Error('build failed');
    });
    await expect(openApiDocument(major)).rejects.toThrow('build failed');
    const representation = await openApiDocument(major);
    expect(JSON.parse(representation.body)).toMatchObject({
      info: { version: '99.0.0' },
    });
  });
});

describe('OpenAPI If-None-Match weak comparison', () => {
  it.each(['*', '"current"'])(
    'handles long optional whitespace around %j',
    (tag) => {
      const whitespace = ' \t'.repeat(8192);
      const header = `${whitespace}${tag}${whitespace}`;
      expect(matchesOpenApiEtag(header, 'W/"current"')).toBe(true);
      expect(matchesOpenApiEtag(`${header}invalid`, 'W/"current"')).toBe(false);
    },
  );

  it.each([
    '*',
    ' \t* ',
    'W/"current"',
    '"current"',
    '"old", W/"current", "other"',
    '"opaque,with,commas", "current"',
    ', , "current",',
  ])('matches the condition %j', (header) => {
    expect(matchesOpenApiEtag(header, 'W/"current"')).toBe(true);
  });

  it.each([
    undefined,
    '',
    '"different"',
    '"CURRENT"',
    'current',
    'w/"current"',
    '"current", invalid',
    '"old" "current"',
    '*, "current"',
    '"unterminated',
    '\u00a0"current"',
    '"current",\u00a0"other"',
  ])('falls back to the full representation for %j', (header) => {
    expect(matchesOpenApiEtag(header, 'W/"current"')).toBe(false);
  });
});
