import { readFileSync } from 'node:fs';

import {
  type GrypeException,
  findGrypeExpiryViolations,
  parseGrypeExceptions,
} from './check-grype-expiry';

const TODAY = '2027-03-02';

function entry(overrides: Partial<GrypeException> = {}): GrypeException {
  return {
    vulnerability: 'CVE-2026-53615',
    reason: 'No bookworm fix; expires 2027-03-02',
    packageName: 'util-linux',
    packageType: 'binary',
    packageLocation: '/usr/bin/getopt',
    ...overrides,
  };
}

describe('Grype exception expiry (#2261)', () => {
  it('parses ignore entries with their package selectors, ignoring comments', () => {
    const text = [
      '# ignore:',
      '#   - vulnerability: CVE-YYYY-XXXXX',
      '#     reason: "Why accepted; expires YYYY-MM-DD"',
      'ignore:',
      '  - vulnerability: CVE-2026-53615',
      '    reason: "No bookworm fix; expires 2027-03-02"',
      '    package:',
      '      name: util-linux',
      '      type: binary',
      '      location: /usr/bin/getopt',
      '  - vulnerability: GHSA-abcd-1234',
      '    reason: "accepted; expires 2028-01-01"',
    ].join('\n');

    expect(parseGrypeExceptions(text)).toEqual([
      entry(),
      {
        vulnerability: 'GHSA-abcd-1234',
        reason: 'accepted; expires 2028-01-01',
        packageName: '',
        packageType: '',
        packageLocation: '',
      },
    ]);
  });

  it('accepts current-day and future expiries', () => {
    expect(findGrypeExpiryViolations([entry()], TODAY)).toEqual([]);
    expect(
      findGrypeExpiryViolations(
        [entry({ reason: 'accepted; expires 2027-03-03' })],
        TODAY,
      ),
    ).toEqual([]);
  });

  it('rejects an expired exception naming identifier, selector, date and remedy', () => {
    const violations = findGrypeExpiryViolations(
      [entry({ reason: 'accepted; expires 2027-03-01' })],
      TODAY,
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('CVE-2026-53615');
    expect(violations[0]).toContain('util-linux/binary//usr/bin/getopt');
    expect(violations[0]).toContain('2027-03-01');
    expect(violations[0]).toContain(
      'renew the date in .grype.yaml or remove the ignore entry',
    );
  });

  it('rejects missing, malformed and ambiguous expiry metadata', () => {
    for (const reason of [
      'accepted with no date',
      'accepted; expires 2027-02-30',
      'accepted; expires 2027-13-01',
      'accepted; expires 2027-3-2',
      'accepted; expires 2027-03-02 or expires 2028-01-01',
    ]) {
      const violations = findGrypeExpiryViolations([entry({ reason })], TODAY);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain('missing or malformed');
    }
  });

  it('reports only the expired entry among many', () => {
    const violations = findGrypeExpiryViolations(
      [
        entry({ reason: 'accepted; expires 2027-03-01' }),
        entry({
          vulnerability: 'GHSA-abcd-1234',
          reason: 'accepted; expires 2028-01-01',
          packageName: '',
          packageType: '',
          packageLocation: '',
        }),
      ],
      TODAY,
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('CVE-2026-53615');
  });

  it('runs before the Grype scans in every scan job', () => {
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    const scheduled = readFileSync(
      '.github/workflows/production-image-scan.yml',
      'utf8',
    );
    const blocks = [
      ci.slice(
        ci.indexOf('\n  image:'),
        ci.indexOf('\n  publish-image:', ci.indexOf('\n  image:')),
      ),
      ci.slice(
        ci.indexOf('\n  publish-image:'),
        ci.indexOf('\n  outbox-evaluation:', ci.indexOf('\n  publish-image:')),
      ),
      scheduled,
    ];

    for (const block of blocks) {
      const checkAt = block.indexOf('check:grype-expiry');
      const installAt = block.indexOf('anchore/grype');
      expect(checkAt).toBeGreaterThanOrEqual(0);
      expect(installAt).toBeGreaterThan(checkAt);
    }
  });
});
