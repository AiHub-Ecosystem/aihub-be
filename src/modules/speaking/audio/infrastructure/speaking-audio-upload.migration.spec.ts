import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

describe('Speaking Audio upload migration', () => {
  it('keeps upload intents and Audio assets organization-scoped and bounded', () => {
    const sql = readFileSync(
      join(
        __dirname,
        '../../../../../prisma/migrations/0025_speaking_audio_assets/migration.sql',
      ),
      'utf8',
    );

    expect(sql).toContain('CREATE TABLE speaking_audio_upload_intents');
    expect(sql).toContain('CREATE TABLE speaking_audio_assets');
    expect(sql).toContain('organization_id         text NOT NULL');
    expect(sql).toContain("environment IN ('production', 'sandbox')");
    expect(sql).toContain('byte_size BETWEEN 100 AND 26214400');
    expect(sql).toContain("status IN ('open', 'rejected')");
    expect(sql).toContain(
      "'orgs/' || organization_id || '/speaking/' || id || '/original'",
    );
    expect(sql).toContain('retention_expires_at');
    expect(sql).not.toContain('redis');
  });

  it('keeps Sandbox Audio references independent of local Organization rows', () => {
    const sql = readFileSync(
      join(
        __dirname,
        '../../../../../prisma/migrations/0026_sandbox_speaking_audio_org_reference/migration.sql',
      ),
      'utf8',
    );

    expect(sql).toContain(
      'DROP CONSTRAINT IF EXISTS speaking_audio_upload_intents_organization_id_fkey',
    );
    expect(sql).toContain(
      'DROP CONSTRAINT IF EXISTS speaking_audio_assets_organization_id_fkey',
    );
    expect(sql).toContain('outside the control plane database');
  });

  it('activates every remaining inactive publication-protocol row without dropping the switch', async () => {
    const sql = await readFile(
      join(
        __dirname,
        '../../../../../prisma/migrations/0118_speaking_audio_publication_activation/migration.sql',
      ),
      'utf8',
    );

    expect(sql).toMatch(
      /UPDATE speaking_audio_publication_protocol\s+SET activated_at = clock_timestamp\(\)\s+WHERE id = true AND activated_at IS NULL;/u,
    );
    expect(sql).not.toMatch(/\bDROP\b/iu);
    expect(sql).not.toMatch(/\bSET\s+NOT\s+NULL\b/iu);
  });
});
