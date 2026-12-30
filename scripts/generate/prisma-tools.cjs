const path = require('node:path');
const fs = require('node:fs');

const packageJsonPath = require.resolve('prisma/package.json');
const prismaPackage = /** @type {{bin?: string | Record<string, string>}} */ (
  JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
);
const prismaBin =
  typeof prismaPackage.bin === 'string'
    ? prismaPackage.bin
    : prismaPackage.bin?.['prisma'];

if (typeof prismaBin !== 'string') {
  throw new Error('The installed Prisma package does not declare its CLI bin.');
}

/** @param {string} output @returns {string} */
function migrationSqlFromUpdateOutput(output) {
  /**
   * @typedef {{ readonly language?: string; readonly body?: string }} SqlPreviewStatement
   * @typedef {{ readonly result?: { readonly operations?: object[]; readonly preview?: { readonly statements?: (SqlPreviewStatement | null)[] } } }} PrismaUpdateOutput
   */
  const envelope = /** @type {PrismaUpdateOutput} */ (JSON.parse(output));
  const operations = envelope.result?.operations;
  const statements = envelope.result?.preview?.statements;
  if (!Array.isArray(operations) || !Array.isArray(statements)) {
    throw new Error('Prisma db update did not include its SQL preview.');
  }
  if (operations.length === 0 || statements.length === 0) return '';

  const bodies = statements.map((statement) => {
    if (typeof statement !== 'object' || statement === null) {
      throw new Error('Prisma db update returned a malformed SQL preview.');
    }
    const language = statement.language;
    const body = statement.body;
    if (language !== 'sql' || typeof body !== 'string') {
      throw new Error('Prisma db update returned a non-SQL preview.');
    }
    return body.trimEnd();
  });

  return `${bodies.join(';\n')};\n`;
}

module.exports = {
  prismaCliPath: path.resolve(path.dirname(packageJsonPath), prismaBin),
  migrationSqlFromUpdateOutput,
};
