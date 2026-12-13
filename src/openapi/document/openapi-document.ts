import { createHash } from 'node:crypto';

import {
  type PublicApiMajorDef,
  latestPublicApiMajor,
} from '@/catalog/majors/public-api-majors';

interface OpenApiRepresentation {
  readonly body: string;
  readonly etag: string;
}

const documents = new Map<number, Promise<OpenApiRepresentation>>();

/** Share the in-flight build too, while retaining the lazy startup boundary. */
export async function openApiDocument(
  major: PublicApiMajorDef = latestPublicApiMajor(),
): Promise<OpenApiRepresentation> {
  const cached = documents.get(major.major);
  if (cached !== undefined) return cached;

  const pending = import('./build-openapi-document')
    .then(({ buildOpenApiDocument }) => {
      const body = JSON.stringify(buildOpenApiDocument(major));
      // A weak validator remains valid if an intermediary applies content coding.
      const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
      return { body, etag };
    })
    .catch((error: unknown) => {
      documents.delete(major.major);
      throw error;
    });
  documents.set(major.major, pending);
  return pending;
}

/** RFC 9110 GET/HEAD preconditions use weak comparison, including tag lists. */
export function matchesOpenApiEtag(
  header: string | undefined,
  etag: string,
): boolean {
  if (header === undefined) return false;
  const condition = header.replace(/^[\t ]+/u, '');
  if (/^\*[\t ]*$/u.test(condition)) return true;
  // Commas are legal inside opaque tags, so splitting on commas is incorrect.
  let remaining = condition;
  let matched = false;
  while (remaining.length > 0) {
    if (remaining.startsWith(',')) {
      remaining = remaining.slice(1).replace(/^[\t ]+/u, '');
      continue;
    }
    const tag = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/u.exec(remaining)?.[0];
    if (tag === undefined) return false;
    matched ||= tag.replace(/^W\//u, '') === etag.replace(/^W\//u, '');
    remaining = remaining.slice(tag.length).replace(/^[\t ]+/u, '');
    if (remaining !== '' && !remaining.startsWith(',')) return false;
  }
  return matched;
}
