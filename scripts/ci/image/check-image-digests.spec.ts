import {
  findImagePinViolations,
  findRehearsalPostgresPinViolations,
} from './check-image-digests';

const DIGEST =
  'sha256:a0aa83bb6b608d6d3471e79745b6be0fd25f09d1ae6a2ad87bb4b0074816ffbf';

describe('image digest pinning (#2384)', () => {
  it('accepts a reference pinned by digest with its tag visible', () => {
    const violations = findImagePinViolations([
      {
        path: '.github/workflows/ci.yml',
        text: `        image: postgres:16-alpine@${DIGEST}\n`,
      },
    ]);

    expect(violations).toEqual([]);
  });

  it('rejects a tag-only service image', () => {
    const violations = findImagePinViolations([
      {
        path: '.github/workflows/ci.yml',
        text: '        image: postgres:16-alpine\n',
      },
    ]);

    expect(violations).toEqual([
      ".github/workflows/ci.yml:1: image 'postgres:16-alpine' is tag-only; pin it as postgres:16-alpine@sha256:<digest>",
    ]);
  });

  it('rejects a tag-only docker run helper image', () => {
    const violations = findImagePinViolations([
      {
        path: 'scripts/ops/firewall/docker-user-guard.spec.sh',
        text: 'docker run --rm --cap-add NET_ADMIN -v "$test_root:/t:ro" alpine:3.22 sh /t/inner.sh\n',
      },
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("image 'alpine:3.22' is tag-only");
  });

  it('ignores comments, GitHub expressions and locally built images', () => {
    const violations = findImagePinViolations([
      {
        path: '.github/workflows/ci.yml',
        text: [
          '        # example only: image: postgres:16-alpine',
          '      image: ${{ steps.plan.outputs.image }}',
          '          docker run --rm --entrypoint sh aihub:image-boot -c true',
          "import { readFileSync } from 'node:fs';",
          '          --env DATABASE_URL=postgres://postgres:pw@postgres:5432/db',
          '          --env REDIS_URL=redis://redis:6379/0',
        ].join('\n'),
      },
    ]);

    expect(violations).toEqual([]);
  });

  it('checks the default of a compose variable indirection', () => {
    const pinned = findImagePinViolations([
      {
        path: 'docker-compose.production.yml',
        text: [
          `    image: \${VAULT_IMAGE:-hashicorp/vault:1.21.4@${DIGEST}}`,
          '    image: ${AIHUB_IMAGE:-aihub-be:local}',
        ].join('\n'),
      },
    ]);
    const tagOnly = findImagePinViolations([
      {
        path: 'docker-compose.production.yml',
        text: '    image: ${VAULT_IMAGE:-hashicorp/vault:1.21.4}\n',
      },
    ]);

    expect(pinned).toEqual([]);
    expect(tagOnly).toEqual([
      "docker-compose.production.yml:1: image 'hashicorp/vault:1.21.4' is tag-only; pin it as hashicorp/vault:1.21.4@sha256:<digest>",
    ]);
  });

  it('checks nested compose variable defaults down to the effective image', () => {
    expect(
      findImagePinViolations([
        {
          path: 'docker-compose.production.yml',
          text: [
            `    image: \${AIHUB_SIGNER_IMAGE:-\${AIHUB_IMAGE:-ghcr.io/example/signer:1.0@${DIGEST}}}`,
            '    image: ${AIHUB_SIGNER_IMAGE:-${AIHUB_IMAGE:-aihub-be:local}}',
            '    image: ${AIHUB_SIGNER_IMAGE:-${AIHUB_IMAGE:-ghcr.io/example/signer:1.0}}',
          ].join('\n'),
        },
      ]),
    ).toEqual([
      "docker-compose.production.yml:3: image 'ghcr.io/example/signer:1.0' is tag-only; pin it as ghcr.io/example/signer:1.0@sha256:<digest>",
    ]);
  });

  it('rejects a tag-only image on a continuation line of a docker run', () => {
    const violations = findImagePinViolations([
      {
        path: '.github/workflows/zero-table-outbox-evaluation.yml',
        text: [
          '          docker run --detach \\',
          '            --name aihub-zero-table-outbox-eval \\',
          '            postgres:16.15 -c wal_level=logical',
        ].join('\n'),
      },
    ]);

    expect(violations).toEqual([
      ".github/workflows/zero-table-outbox-evaluation.yml:3: image 'postgres:16.15' is tag-only; pin it as postgres:16.15@sha256:<digest>",
    ]);
  });

  it('requires restore-postgres-rehearsal.sh to match docker-compose.production.yml without an override', () => {
    const compose = `services:\n  aihub-postgres:\n    image: postgres:16.15-alpine@${DIGEST}\n  redis:\n    image: redis:7.4.4-alpine@${DIGEST}\n`;
    expect(
      findRehearsalPostgresPinViolations(
        compose,
        `readonly POSTGRES_IMAGE=postgres:16.15-alpine@${DIGEST}\n`,
      ),
    ).toEqual([]);

    expect(
      findRehearsalPostgresPinViolations(
        compose,
        `readonly POSTGRES_IMAGE=postgres:16.14-alpine@${DIGEST}\n`,
      ),
    ).toEqual([
      `scripts/ops/backups/restore-postgres-rehearsal.sh: POSTGRES_IMAGE 'postgres:16.14-alpine@${DIGEST}' does not match docker-compose.production.yml aihub-postgres image 'postgres:16.15-alpine@${DIGEST}'`,
    ]);

    expect(
      findRehearsalPostgresPinViolations(
        compose,
        `readonly POSTGRES_IMAGE=\${AIHUB_REHEARSAL_POSTGRES_IMAGE:-postgres:16.15-alpine@${DIGEST}}\n`,
      ),
    ).toEqual([
      'scripts/ops/backups/restore-postgres-rehearsal.sh: POSTGRES_IMAGE must be a fixed readonly literal with no environment override',
    ]);
  });
});
