import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const workflow = (name: string) =>
  readFileSync(
    resolve(__dirname, '../../../.github/workflows', name),
    'utf8',
  ).replaceAll('\r\n', '\n');

/** The text of one job, up to the next job or the end of the file. */
function job(name: string): string {
  const [, body] = workflow('cd.yml').split(`\n  ${name}:\n`);
  return body?.split(/\n {2}[a-z-]+:\n/)[0] ?? '';
}

describe('release approval before a deployment (ADR-0267)', () => {
  it('asks once, after the image is verified and before the host is touched', () => {
    expect(job('approve')).toContain('needs: resolve\n');
    expect(job('approve')).toContain('name: production-release\n');
    expect(job('deploy')).toContain('needs: [resolve, approve]\n');
    expect(
      workflow('cd.yml').match(/name: production-release$/gm),
    ).toHaveLength(1);
  });

  it('refuses to deploy when the environment has no reviewer', () => {
    expect(job('approve')).toContain('.type == "required_reviewers"');
    expect(job('approve')).toMatch(/refusing to deploy.*\n\s+exit 1/);
  });

  it('does not make CI wait for a release approval', () => {
    expect(workflow('ci.yml')).not.toContain('production-release');
  });
});
