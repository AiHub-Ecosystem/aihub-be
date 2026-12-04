import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';

const originalSpawnSync = childProcess.spawnSync;
const wrappingTokens = new Set([
  'wrap-runtime-sentinel',
  'wrap-pgbouncer-sentinel',
]);
const records = [];

childProcess.spawnSync = (command, args, options) => {
  if (command !== 'vault') {
    return originalSpawnSync(command, args, options);
  }

  const vaultArgs = Array.isArray(args) ? args : [];
  const childEnvironment = options?.env ?? process.env;
  const scenario = process.env.MOCK_VAULT_SCENARIO ?? 'success';
  const unwrappedToken = vaultArgs[2] ?? childEnvironment.VAULT_TOKEN;
  const wrapsRuntime = unwrappedToken === 'wrap-runtime-sentinel';
  records.push({
    args: vaultArgs.map((argument) =>
      wrappingTokens.has(argument) ? '<redacted>' : argument,
    ),
    argvContainsWrappingToken: vaultArgs.some((argument) =>
      wrappingTokens.has(argument),
    ),
    operatorTokenRetained:
      vaultArgs[0] !== 'unwrap' &&
      childEnvironment.VAULT_TOKEN === 'operator-token-sentinel',
    wrappingTokenScopedToChild:
      vaultArgs[0] === 'unwrap' &&
      (wrapsRuntime
        ? childEnvironment.VAULT_TOKEN === 'wrap-runtime-sentinel'
        : childEnvironment.VAULT_TOKEN === 'wrap-pgbouncer-sentinel'),
  });
  writeFileSync(
    process.env.MOCK_VAULT_CAPTURE_FILE,
    JSON.stringify(records),
  );

  const response = (stdout = '', status = 0, stderr = '') => ({
    status,
    stdout,
    stderr,
  });

  if (vaultArgs[0] === 'auth' && vaultArgs[1] === 'list') {
    return response('{"approle/":{}}');
  }

  const secretIdRole = vaultArgs.find((argument) =>
    argument.endsWith('/secret-id'),
  );
  if (vaultArgs[0] === 'write' && secretIdRole !== undefined) {
    if (scenario === 'malformed-wrapped-json') {
      return response('not-json');
    }
    if (scenario === 'missing-wrap-token') {
      return response('{"wrap_info":{}}');
    }
    const token = secretIdRole.includes('pgbouncer')
      ? 'wrap-pgbouncer-sentinel'
      : 'wrap-runtime-sentinel';
    return response(JSON.stringify({ wrap_info: { token } }));
  }

  if (vaultArgs[0] === 'unwrap') {
    if (scenario === 'failed-unwrap') {
      return response('', 1, 'mock Vault unwrap failed');
    }
    if (scenario === 'malformed-unwrapped-json') {
      return response('not-json');
    }
    if (scenario === 'missing-secret-id') {
      return response('{"data":{}}');
    }
    const secretId = wrapsRuntime
      ? 'runtime-secret-id-sentinel'
      : 'pgbouncer-secret-id-sentinel';
    return response(JSON.stringify({ data: { secret_id: secretId } }));
  }

  return response();
};

syncBuiltinESMExports();
