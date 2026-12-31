import { existsSync, readFileSync } from 'node:fs';

function jobBlock(workflow: string, job: string, nextJob?: string): string {
  const start = workflow.indexOf(`\n  ${job}:`);
  const end =
    nextJob === undefined
      ? workflow.length
      : workflow.indexOf(`\n  ${nextJob}:`, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return workflow.slice(start, end);
}

function atLeast(version: string | undefined, minimum: string): boolean {
  return (
    version !== undefined &&
    version.localeCompare(minimum, 'en', { numeric: true }) >= 0
  );
}

describe('container image vulnerability scanning (#331)', () => {
  it('defines a valid .grype.yaml ignore configuration file', () => {
    expect(existsSync('.grype.yaml')).toBe(true);
    const content = readFileSync('.grype.yaml', 'utf8');
    expect(content).toMatch(/^ignore:\s*(?:\[\])?$/m);
  });

  it('scans the booted image and operational support images in ci.yml before publishing', () => {
    const ciContent = readFileSync('.github/workflows/ci.yml', 'utf8');
    const start = ciContent.indexOf('\n  image:');
    const end = ciContent.indexOf('\n  publish-image:', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const imageJob = ciContent.slice(start, end);

    expect(imageJob).toContain(
      "docker image inspect --format '{{.Id}}' aihub:image-boot",
    );
    expect(imageJob).toContain(
      'docker build -t aihub-guard:scan -f ops/firewall/guard.Dockerfile scripts/ops/firewall',
    );
    expect(imageJob).toContain(
      "docker image inspect --format '{{.Id}}' aihub-guard:scan",
    );
    expect(imageJob).toContain(
      "docker image inspect --format '{{.Id}}' aihub-ssh-tunnel:scan",
    );
    expect(imageJob.match(/grype "docker:\$image_id"/g) ?? []).toHaveLength(6);
    expect(imageJob).toContain('aihub:image-boot');
    expect(imageJob).toContain('--target contract-signer');
    expect(imageJob).toContain('node_modules/prisma/dist/prisma.js --version');
    expect(imageJob).toContain('ops/firewall/guard.Dockerfile');
    expect(imageJob).toContain('ops/monitoring/ssh-tunnel.Dockerfile');
    expect(imageJob).toContain('--only-fixed');
    expect(imageJob).toContain('--fail-on high');
  });

  it('defines a scheduled production image scan workflow', () => {
    const path = '.github/workflows/production-image-scan.yml';
    expect(existsSync(path)).toBe(true);
    const content = readFileSync(path, 'utf8');

    expect(content).toMatch(/cron:\s*['"]0 4 \* \* \*['"]/);
    expect(content).toContain('workflow_dispatch:');
    expect(content).toContain('grype');
    expect(content).toContain('--only-fixed');
    expect(content).toContain('packages: read');
    expect(content).toContain('docker login ghcr.io');
    expect(content).toContain('gh run download');
    expect(content).toContain('image-digest');
    expect(content).toContain('image="ghcr.io/${GITHUB_REPOSITORY,,}@$digest"');
    expect(content).toContain('has_fixable_vulnerabilities=true');
    expect(content).toContain('report_file=$fixable_cves');
    expect(content).toContain(
      "steps.grype_scan.outputs.has_fixable_vulnerabilities == 'true'",
    );
    expect(content).toContain('cat "$REPORT_FILE"');
    expect(content).toContain('.vulnerability.fix.state == "fixed"');
    expect(content).toContain('.vulnerability.severity == "High"');
    expect(content).toContain('.vulnerability.severity == "Critical"');
    expect(content.match(/\.vulnerability\.fix\.state/g) ?? []).toHaveLength(1);
    expect(content).not.toContain('|| true');
    expect(content).toContain('gh issue');
  });

  it('publishes both SPDX and CycloneDX SBOMs for the same image digest', () => {
    const content = readFileSync('.github/workflows/ci.yml', 'utf8');
    const start = content.indexOf('\n  publish-image:');
    const end = content.indexOf('\n  outbox-evaluation:', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const publishJob = content.slice(start, end);

    expect(publishJob).toContain('syft "$IMAGE_REF"');
    expect(publishJob).toContain('-o spdx-json=image-sbom.spdx.json');
    expect(publishJob).toContain('-o cyclonedx-json=image-sbom.cyclonedx.json');
    expect(publishJob).toContain('test -s image-sbom.cyclonedx.json');
    expect(publishJob).toContain('name: image-sbom');
    expect(publishJob).toContain('image-sbom.spdx.json');
    expect(publishJob).toContain('image-sbom.cyclonedx.json');
  });

  it('audits production dependencies and tracks Bun dependencies with Dependabot', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const auditStart = workflow.indexOf('\n  audit:');
    const auditEnd = workflow.indexOf('\n  database:', auditStart);
    expect(auditStart).toBeGreaterThanOrEqual(0);
    expect(auditEnd).toBeGreaterThan(auditStart);
    expect(workflow.slice(auditStart, auditEnd)).toContain(
      'bun audit --prod --audit-level=high',
    );

    const dependabot = readFileSync('.github/dependabot.yml', 'utf8');
    expect(dependabot).toContain('package-ecosystem: "bun"');
    expect(dependabot).toContain('interval: "weekly"');
  });

  it('writes and publishes SARIF for the booted image vulnerability scan', () => {
    const content = readFileSync('.github/workflows/ci.yml', 'utf8');
    const start = content.indexOf('\n  image:');
    const end = content.indexOf('\n  publish-image:', start);
    const imageJob = content.slice(start, end);

    expect(imageJob).toContain(
      'grype "docker:$image_id" --only-fixed --fail-on high',
    );
    expect(imageJob).toContain(
      '--output sarif=production-image-vulnerabilities.sarif',
    );
    expect(imageJob).toContain('name: dependency-vulnerability-sarif');
    expect(imageJob).toContain('path: production-image-vulnerabilities.sarif');
    expect(imageJob).toContain('if: always()');
  });

  it('pins build and hardened runtime stages to one versioned Node 22 digest', () => {
    const dockerfile = readFileSync('Dockerfile', 'utf8');
    const base = dockerfile.match(
      /^FROM (node:22\.\d+\.\d+-bookworm-slim@sha256:[a-f0-9]{64}) AS base$/m,
    )?.[1];
    const hardenedRuntime = dockerfile.match(
      /^FROM (node:22\.\d+\.\d+-bookworm-slim@sha256:[a-f0-9]{64}) AS hardened-node-runtime$/m,
    )?.[1];

    expect(base).toBeDefined();
    expect(hardenedRuntime).toBe(base);
    expect(dockerfile).toMatch(
      /^FROM hardened-node-runtime AS contract-signer$/m,
    );
    expect(dockerfile).toMatch(/^FROM hardened-node-runtime AS runtime$/m);
  });

  describe('scanner pins and vulnerability database freshness (#2123)', () => {
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    const scheduled = readFileSync(
      '.github/workflows/production-image-scan.yml',
      'utf8',
    );
    const grypeJobs = {
      image: jobBlock(ci, 'image', 'publish-image'),
      'publish-image': jobBlock(ci, 'publish-image', 'outbox-evaluation'),
      scan: jobBlock(scheduled, 'scan'),
    };
    const pinned = (tool: string, text: string) =>
      [
        ...text.matchAll(
          new RegExp(
            `releases/download/v(\\d+\\.\\d+\\.\\d+)/${tool}_\\1_linux_amd64\\.tar\\.gz`,
            'g',
          ),
        ),
      ].map((match) => match[1]);

    it('installs one Grype release that reads the maintained v6 database schema', () => {
      const versions = [...pinned('grype', ci), ...pinned('grype', scheduled)];

      expect(versions).toHaveLength(3);
      expect(new Set(versions).size).toBe(1);
      expect(atLeast(versions[0], '0.88.0')).toBe(true);
    });

    it('pins one Syft release at or above 1.57.0', () => {
      const versions = pinned('syft', ci);

      expect(versions).toHaveLength(1);
      expect(atLeast(versions[0], '1.57.0')).toBe(true);
    });

    it.each(Object.entries(grypeJobs))(
      'fails the %s job scans on a stale or unreachable database feed',
      (_job, block) => {
        expect(block).toContain('GRYPE_DB_VALIDATE_AGE: "true"');
        expect(block).toContain('GRYPE_DB_MAX_ALLOWED_BUILT_AGE: 120h');
        expect(block).toContain('GRYPE_DB_REQUIRE_UPDATE_CHECK: "true"');
        expect(block).toContain('"$RUNNER_TEMP/grype" db update');
      },
    );

    it.each(Object.entries(grypeJobs))(
      'prints the database schema and build date the %s job scanned with',
      (_job, block) => {
        expect(block).toMatch(
          /"\$RUNNER_TEMP\/grype" db status\n[^\n]*\n\s*\} >> "\$GITHUB_STEP_SUMMARY"/,
        );
      },
    );

    it('records the pinned scanner versions and the freshness threshold in the runbook', () => {
      const doc = readFileSync(
        'docs/operations/image-vulnerability-scanning.md',
        'utf8',
      );

      expect(doc).toContain(`Grype \`${pinned('grype', ci)[0]}\``);
      expect(doc).toContain(`Syft \`${pinned('syft', ci)[0]}\``);
      expect(doc).toContain('`GRYPE_DB_MAX_ALLOWED_BUILT_AGE` = `120h`');
    });
  });

  describe('shared runtime base remediation (#2123)', () => {
    const dockerfile = readFileSync('Dockerfile', 'utf8');
    const hardenedRuntime = dockerfile.slice(
      dockerfile.indexOf(' AS hardened-node-runtime'),
      dockerfile.indexOf('\nFROM hardened-node-runtime AS contract-signer'),
    );

    it('drops npm before either runtime image is built', () => {
      expect(hardenedRuntime).toMatch(
        /rm -rf[^\n]*(?:\\\n[^\n]*)*\/usr\/local\/lib\/node_modules\/npm/,
      );
      expect(hardenedRuntime).toContain('/usr/local/bin/npm');
      expect(hardenedRuntime).toContain('/usr/local/bin/npx');
    });

    it('pins every Debian package the shared runtime base upgrades', () => {
      const install = hardenedRuntime.match(
        /apt-get install[\s\S]*?(?=&&|\n\n)/,
      )?.[0];
      const packages = (install ?? '')
        .split(/\s+/)
        .filter((word) => /^[a-z0-9][a-z0-9.+-]*=/.test(word));

      expect(install).toContain('--only-upgrade');
      expect(packages).toContain('login=1:4.13.1+dfsg1-0+deb12u1');
      expect(packages).toContain('passwd=1:4.13.1+dfsg1-0+deb12u1');
      expect(packages).toContain('libc6=2.36-9+deb12u15');
      expect(packages).toContain('libc-bin=2.36-9+deb12u15');
      expect(packages).toContain('bsdutils=1:2.38.1-5+deb12u4');
      expect(packages).toContain('util-linux=2.38.1-5+deb12u4');
      expect(packages).toContain('util-linux-extra=2.38.1-5+deb12u4');
      expect(packages).toContain('libblkid1=2.38.1-5+deb12u4');
      expect(packages).toContain('libmount1=2.38.1-5+deb12u4');
      expect(packages).toContain('libsmartcols1=2.38.1-5+deb12u4');
      expect(packages).toContain('libuuid1=2.38.1-5+deb12u4');
      expect(packages).toContain('mount=2.38.1-5+deb12u4');
      expect(packages).toContain('libzstd1=1.5.4+dfsg2-5+deb12u1');
      expect(packages.length).toBeGreaterThan(0);
      for (const pinned of packages) {
        expect(pinned).toMatch(/^[a-z0-9][a-z0-9.+-]*=[\w.:+~-]+$/);
      }
    });

    it.each([
      'ops/firewall/guard.Dockerfile',
      'ops/monitoring/ssh-tunnel.Dockerfile',
    ])('upgrades the Alpine base packages in %s', (path) => {
      expect(readFileSync(path, 'utf8')).toContain('apk upgrade --no-cache');
    });

    it('gives every accepted CVE a reason with an expiry date', () => {
      const grype = readFileSync('.grype.yaml', 'utf8');
      const entries = grype.match(/^\s*- vulnerability: \S+/gm) ?? [];
      const reasons =
        grype.match(/^\s*reason: .*expires \d{4}-\d{2}-\d{2}/gm) ?? [];

      expect(reasons).toHaveLength(entries.length);
    });
  });

  it('documents the base-image digest bump procedure and accepted CVE policy', () => {
    const docPath = 'docs/operations/image-vulnerability-scanning.md';
    expect(existsSync(docPath)).toBe(true);
    const content = readFileSync(docPath, 'utf8');
    expect(content).toContain('.grype.yaml');
    expect(content).toContain('digest');
    expect(content).toContain('--only-fixed');
    expect(content).toContain('Grype itself does not enforce expiry');
    expect(content).toContain('bun run check:grype-expiry');
  });
});
