const { migrationSqlFromUpdateOutput } = require('./prisma-tools.cjs') as {
  migrationSqlFromUpdateOutput: (output: string) => string;
};

describe('Prisma db update SQL preview', () => {
  it('writes SQL statements from the structured preview', () => {
    const output = JSON.stringify({
      result: {
        operations: [{ id: 'table.example', operationClass: 'additive' }],
        preview: {
          statements: [
            { language: 'sql', body: 'CREATE TABLE example (id integer)' },
            {
              language: 'sql',
              body: 'CREATE INDEX example_id_idx ON example (id)',
            },
          ],
        },
      },
    });

    expect(migrationSqlFromUpdateOutput(output)).toBe(
      'CREATE TABLE example (id integer);\nCREATE INDEX example_id_idx ON example (id);\n',
    );
  });

  it('returns an empty preview when Prisma plans no operations', () => {
    const output = JSON.stringify({
      result: { operations: [], preview: { statements: [] } },
    });

    expect(migrationSqlFromUpdateOutput(output)).toBe('');
  });
});
