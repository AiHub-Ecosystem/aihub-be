import { type PublicApiMajorDef } from '@/catalog/majors/public-api-majors';
import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import { docsPage, versionedDocumentMajor } from './openapi.controller';

describe('versioned contracts with two supported majors and one retired', () => {
  const sunset = {
    successor: 2,
    deprecationAt: '2027-01-01T00:00:00Z',
    sunsetAt: '2028-01-01T00:00:00Z',
  };
  const majors: readonly PublicApiMajorDef[] = [
    {
      major: 1,
      contractVersion: '1.4.0',
      status: 'retired',
      releasedAt: '2026-10-27',
      sunset,
    },
    {
      major: 2,
      contractVersion: '2.3.0',
      status: 'supported',
      releasedAt: '2027-01-01',
      sunset: { ...sunset, successor: 3, sunsetAt: '2029-01-01T00:00:00Z' },
    },
    {
      major: 3,
      contractVersion: '3.0.0',
      status: 'supported',
      releasedAt: '2028-01-01',
    },
  ];

  it('serves each supported major and no retired one', () => {
    expect(versionedDocumentMajor('v2.json', majors)?.contractVersion).toBe(
      '2.3.0',
    );
    expect(versionedDocumentMajor('v3.json', majors)?.contractVersion).toBe(
      '3.0.0',
    );
    expect(versionedDocumentMajor('v1.json', majors)).toBeUndefined();
    expect(versionedDocumentMajor('v4.json', majors)).toBeUndefined();
  });

  it('builds each document from its own major only', () => {
    const document = buildOpenApiDocument({
      major: 3,
      contractVersion: '3.0.0',
      status: 'supported',
      releasedAt: '2028-01-01',
    }) as { info: { version: string }; paths: Record<string, unknown> };

    expect(document.info.version).toBe('3.0.0');
    expect(Object.keys(document.paths)).toEqual([]);
  });

  it('lists only supported majors in the /docs selector, newest marked current', () => {
    const page = docsPage('v2', majors);

    expect(page).toContain('<option value="v3">v3 (current)</option>');
    expect(page).toContain('<option value="v2" selected>v2</option>');
    expect(page).not.toContain('value="v1"');
    expect(page).toContain('data-url="/openapi/v2.json"');
  });
});
