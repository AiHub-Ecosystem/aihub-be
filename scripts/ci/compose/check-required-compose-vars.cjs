const { readFileSync } = require('node:fs');

/** @param {string} compose @param {string} envTemplate */
function validateRequiredComposeVariables(compose, envTemplate) {
  const documented = new Set(
    [...envTemplate.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]),
  );
  const required = new Set(
    [...compose.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)].map((match) => match[1]),
  );
  const missing = [...required].filter((name) => !documented.has(name));
  if (missing.length > 0) {
    throw new Error(
      `required Compose variables missing from .env.production.example: ${missing.join(', ')}`,
    );
  }
}

if (require.main === module) {
  validateRequiredComposeVariables(
    readFileSync('docker-compose.production.yml', 'utf8'),
    readFileSync('.env.production.example', 'utf8'),
  );
}

module.exports = { validateRequiredComposeVariables };
