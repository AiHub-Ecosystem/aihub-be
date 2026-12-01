'use strict';

const { generateKeyPairSync } = require('node:crypto');

/** @returns {string} */
function createTestSigningKey() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

module.exports = { createTestSigningKey };
