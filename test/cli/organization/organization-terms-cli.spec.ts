import { runCli } from '../../support/cli/cli-runner';

const TARGET = ['org:set-terms', '--org', 'org_acme', '--actor', 'ops-alice'];

describe('organization terms CLI', () => {
  it.each([
    ['no term', [], 'needs at least one of --entitlements'],
    ['an empty entitlement list', ['--entitlements', ' , '], '--entitlements'],
    ['a zero rate limit', ['--rate-limit-rpm', '0'], '--rate-limit-rpm'],
    ['a fractional ceiling', ['--max-concurrent', '1.5'], '--max-concurrent'],
    ['a blank quota', ['--monthly-quota', ' '], '--monthly-quota'],
    [
      'a quota the column cannot hold',
      ['--monthly-quota', '2147483648'],
      '--monthly-quota',
    ],
    ['an unclear hard stop', ['--hard-stop', 'yes'], '--hard-stop'],
  ])('refuses %s by name with exit 2', async (_, args, named) => {
    const result = await runCli([...TARGET, ...args]);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(named);
  });

  it.each([
    [
      'a missing actor',
      ['org:set-terms', '--org', 'org_acme', '--hard-stop', 'true'],
    ],
    [
      'a missing Organization',
      ['org:set-terms', '--actor', 'ops-alice', '--hard-stop', 'true'],
    ],
    ['an unknown option', [...TARGET, '--monthly-qouta', '10']],
  ])('refuses %s with exit 2', async (_, args) => {
    const result = await runCli(args);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Command failed');
  });

  it('accepts valid terms, failing operationally without a database', async () => {
    const result = await runCli([...TARGET, '--monthly-quota', 'none']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Command failed');
  });
});
