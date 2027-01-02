import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import tsModule from 'typescript';
import {
  CAST_ALLOWLIST,
  DIRECT_TRANSACTION_ALLOWED,
  SESSION_CONTINUATION_USERS,
  UNSCOPED_IDENTITY_CLIENT_ALLOWED,
} from './architecture-allowlists.mjs';
import cacheHelpers from './dependency-cruiser-cache.cjs';

const ts = /** @type {typeof import('typescript')} */ (tsModule);

/** @param {string} directory @returns {string[]} */
function collectTypeScriptFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
}

/**
 * Whether a rule keyed on one of these names can match this source. Parsing is
 * most of this check's time, and a rule cannot match a name the text does not
 * contain. An escape sequence can spell a name without containing it, so a file
 * with one is always parsed.
 *
 * @param {string} source @param {string[]} names @returns {boolean}
 */
function mayName(source, ...names) {
  return (
    names.some((name) => source.includes(name)) ||
    /\\(?:[ux]|\r?\n)/.test(source)
  );
}

/** @param {string} moduleUrl @param {string | undefined} argv1 @returns {boolean} */
function isEntryPoint(moduleUrl, argv1) {
  return (
    typeof argv1 === 'string' &&
    argv1.length > 0 &&
    moduleUrl === pathToFileURL(argv1).href
  );
}

/**
 * Every source-text rule, in one place and callable without a process (#1484).
 * The CLI below runs it over the real tree. A spec passes `files` and
 * `readSource` to check a fixture held in memory: only the listed files are
 * read, nothing is written to disk, and the operation catalog and the pnpm scan
 * are checked only for the files given.
 *
 * `stoppedEarly` keeps the CLI's old order: when the first group of rules fails,
 * the second group never runs and neither does dependency-cruiser.
 *
 * @param {{ root: string, files?: readonly string[], readSource?: (file: string) => string }} options
 * @returns {{ failures: string[], stoppedEarly: boolean }}
 */
export function collectSourceTextFailures(options) {
  const { root } = options;
  const virtual = options.files !== undefined;
  const readSource =
    options.readSource ?? ((file) => readFileSync(file, 'utf8'));
  const srcDirectory = join(root, 'src');
  const allFiles = options.files ?? collectTypeScriptFiles(srcDirectory);
  const sourceFiles = allFiles.filter((file) => file.endsWith('.ts'));
  const specFiles = virtual
    ? sourceFiles.filter((file) => file.endsWith('.spec.ts'))
    : ['src', 'test', 'scripts'].flatMap((directory) =>
        collectTypeScriptFiles(join(root, directory)).filter((file) =>
          file.endsWith('.spec.ts'),
        ),
      );
  /** @type {Map<string, string>} */
  const sourceTextByPath = new Map();
  /** @type {string[]} */
  const failures = [];

  /** @param {string} file @returns {string} */
  function sourceText(file) {
    let source = sourceTextByPath.get(file);
    if (source === undefined) {
      source = readSource(file);
      sourceTextByPath.set(file, source);
    }
    return source;
  }

  for (const file of specFiles) {
    const source = sourceText(file);
    // Every timer name below derives from `setTimeout`, so a spec that never
    // mentions it has no timer to find; only the text rules read it.
    const sourceFile = ts.createSourceFile(
      file,
      mayName(source, 'setTimeout') ? source : '',
      ts.ScriptTarget.Latest,
      true,
    );
    const relativePath = relative(root, file).replace(/\\/g, '/');
    const lines = source.split(/\r?\n/);
    const timerFunctions = new Set(['setTimeout']);
    const timerPrimitives = new Set(['setTimeout']);
    /** @type {Set<string>} */
    const timerPromiseFunctions = new Set();
    /** @type {Map<import('typescript').Node, Set<string>>} */
    const scopedTimerFunctions = new Map();
    /** @type {Map<import('typescript').Node, Set<string>>} */
    const scopedTimerPrimitives = new Map();
    /** @type {Map<import('typescript').Node, Set<string>>} */
    const scopedTimerPromiseFunctions = new Map();
    const imports = sourceFile.statements.filter(ts.isImportDeclaration);
    for (const statement of imports) {
      if (
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        !['node:timers/promises', 'timers/promises'].includes(
          statement.moduleSpecifier.text,
        ) ||
        statement.importClause?.namedBindings === undefined ||
        !ts.isNamedImports(statement.importClause.namedBindings)
      ) {
        continue;
      }
      for (const element of statement.importClause.namedBindings.elements) {
        if (
          element.propertyName?.text === 'setTimeout' ||
          element.name.text === 'setTimeout'
        ) {
          timerFunctions.add(element.name.text);
          timerPrimitives.add(element.name.text);
          timerPromiseFunctions.add(element.name.text);
        }
      }
    }

    /** @type {Map<import('typescript').Node, Set<string>>} */
    const timerWaitVariables = new Map();

    let foundTimerFunction = true;
    while (foundTimerFunction) {
      foundTimerFunction = false;
      collectTimerFunctions(sourceFile, () => {
        foundTimerFunction = true;
      });
    }

    let foundTimerWaitVariable = true;
    while (foundTimerWaitVariable) {
      foundTimerWaitVariable = false;
      collectTimerWaitVariables(sourceFile, () => {
        foundTimerWaitVariable = true;
      });
    }

    /** @param {import('typescript').Node} node @returns {boolean} */
    function containsTimerWait(node) {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (hasTimerPrimitive(node.expression) ||
          hasTimerPromiseFunction(node.expression))
      ) {
        return true;
      }
      if (ts.isIdentifier(node) && hasTimerWaitVariable(node)) {
        return true;
      }
      return node.getChildren(sourceFile).some(containsTimerWait);
    }

    /** @param {import('typescript').Identifier} node @returns {boolean} */
    function hasTimerWaitVariable(node) {
      if (
        ts.isPropertyAccessExpression(node.parent) &&
        node.parent.name === node
      ) {
        return false;
      }
      let scope = node.parent;
      while (scope !== undefined && !ts.isFunctionLike(scope)) {
        scope = scope.parent;
      }
      while (scope !== undefined) {
        if (timerWaitVariables.get(scope)?.has(node.text) === true) return true;
        scope = scope.parent;
        while (scope !== undefined && !ts.isFunctionLike(scope)) {
          scope = scope.parent;
        }
      }
      return timerWaitVariables.get(sourceFile)?.has(node.text) ?? false;
    }

    /** @param {import('typescript').Identifier} name @returns {boolean} */
    function hasTimerFunction(name) {
      return hasScopedFunction(name, scopedTimerFunctions, timerFunctions);
    }

    /** @param {import('typescript').Identifier} name @returns {boolean} */
    function hasTimerPromiseFunction(name) {
      return hasScopedFunction(
        name,
        scopedTimerPromiseFunctions,
        timerPromiseFunctions,
      );
    }

    /** @param {import('typescript').Identifier} name @returns {boolean} */
    function hasTimerPrimitive(name) {
      return hasScopedFunction(name, scopedTimerPrimitives, timerPrimitives);
    }

    /**
     * @param {import('typescript').Identifier} name
     * @param {Map<import('typescript').Node, Set<string>>} scopedNames
     * @param {Set<string>} moduleNames
     * @returns {boolean}
     */
    function hasScopedFunction(name, scopedNames, moduleNames) {
      let scope = name.parent;
      while (scope !== undefined && !ts.isFunctionLike(scope)) {
        scope = scope.parent;
      }
      while (scope !== undefined) {
        if (scopedNames.get(scope)?.has(name.text) === true) return true;
        scope = scope.parent;
        while (scope !== undefined && !ts.isFunctionLike(scope)) {
          scope = scope.parent;
        }
      }
      return (
        scopedNames.get(sourceFile)?.has(name.text) ??
        moduleNames.has(name.text)
      );
    }

    /** @param {import('typescript').Node} node @returns {import('typescript').Node} */
    function declarationScope(node) {
      let scope = node.parent;
      while (scope !== undefined && !ts.isFunctionLike(scope)) {
        scope = scope.parent;
      }
      return scope ?? sourceFile;
    }

    /**
     * @param {Map<import('typescript').Node, Set<string>>} scopedNames
     * @param {Set<string>} moduleNames
     * @param {import('typescript').Node} scope
     * @param {string} name
     */
    function addFunctionName(scopedNames, moduleNames, scope, name) {
      if (scope === sourceFile) {
        moduleNames.add(name);
        return;
      }
      let names = scopedNames.get(scope);
      if (names === undefined) {
        names = new Set();
        scopedNames.set(scope, names);
      }
      names.add(name);
    }

    /** @param {import('typescript').Node} node @param {() => void} found */
    function collectTimerWaitVariables(node, found) {
      const initializer = ts.isVariableDeclaration(node)
        ? node.initializer
        : undefined;
      const isPromiseCombinator =
        initializer !== undefined &&
        ts.isCallExpression(initializer) &&
        ts.isPropertyAccessExpression(initializer.expression) &&
        ts.isIdentifier(initializer.expression.expression) &&
        initializer.expression.expression.text === 'Promise' &&
        ['all', 'allSettled', 'any', 'race'].includes(
          initializer.expression.name.text,
        );
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        initializer !== undefined &&
        ((ts.isNewExpression(initializer) &&
          ts.isIdentifier(initializer.expression) &&
          initializer.expression.text === 'Promise') ||
          isPromiseCombinator ||
          ts.isIdentifier(initializer) ||
          (ts.isCallExpression(initializer) &&
            ts.isIdentifier(initializer.expression) &&
            hasTimerPromiseFunction(initializer.expression))) &&
        containsTimerWait(initializer)
      ) {
        /** @type {import('typescript').Node | undefined} */
        let scope = node.parent;
        while (scope !== undefined && !ts.isFunctionLike(scope)) {
          scope = scope.parent;
        }
        const owner = scope ?? sourceFile;
        let variables = timerWaitVariables.get(owner);
        if (variables === undefined) {
          variables = new Set();
          timerWaitVariables.set(owner, variables);
        }
        if (!variables.has(node.name.text)) {
          variables.add(node.name.text);
          found();
        }
      }
      node.forEachChild((child) => collectTimerWaitVariables(child, found));
    }

    /** @param {import('typescript').Node} node @param {() => void} found */
    function collectTimerFunctions(node, found) {
      let name;
      let body;
      let functionNode;
      let isTimerAlias = false;
      let isTimerPrimitiveAlias = false;
      if (ts.isFunctionDeclaration(node)) {
        name = node.name;
        body = node.body;
        functionNode = node;
      } else if (
        ts.isVariableDeclaration(node) &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) ||
          ts.isFunctionExpression(node.initializer))
      ) {
        name = ts.isIdentifier(node.name) ? node.name : undefined;
        body = node.initializer;
        functionNode = node.initializer;
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        ts.isIdentifier(node.initializer) &&
        hasTimerFunction(node.initializer)
      ) {
        name = node.name;
        isTimerAlias = true;
        isTimerPrimitiveAlias = hasTimerPrimitive(node.initializer);
      }
      if (
        name !== undefined &&
        !hasTimerFunction(name) &&
        (isTimerAlias || (body !== undefined && containsTimerWait(body)))
      ) {
        const scope = declarationScope(node);
        addFunctionName(scopedTimerFunctions, timerFunctions, scope, name.text);
        if (isTimerPrimitiveAlias) {
          addFunctionName(
            scopedTimerPrimitives,
            timerPrimitives,
            scope,
            name.text,
          );
        }
        found();
        if (functionNode !== undefined && returnsTimerPromise(functionNode)) {
          addFunctionName(
            scopedTimerPromiseFunctions,
            timerPromiseFunctions,
            scope,
            name.text,
          );
        }
      }
      node.forEachChild((child) => collectTimerFunctions(child, found));
    }

    /** @param {import('typescript').Node} node @returns {boolean} */
    function returnsTimerPromise(node, root = true) {
      if (!root && ts.isFunctionLike(node)) return false;
      if (
        ts.isArrowFunction(node) &&
        !ts.isBlock(node.body) &&
        ts.isCallExpression(node.body) &&
        ts.isPropertyAccessExpression(node.body.expression) &&
        ts.isIdentifier(node.body.expression.expression) &&
        node.body.expression.expression.text === 'Promise'
      ) {
        return true;
      }
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        const expression = node.expression;
        if (
          (ts.isNewExpression(expression) &&
            ts.isIdentifier(expression.expression) &&
            expression.expression.text === 'Promise') ||
          (ts.isCallExpression(expression) &&
            ts.isIdentifier(expression.expression) &&
            hasTimerPromiseFunction(expression.expression))
        ) {
          return true;
        }
      }
      return node
        .getChildren(sourceFile)
        .some((child) => returnsTimerPromise(child, false));
    }

    /** @param {import('typescript').Node} node @returns {boolean} */
    function hasMarkedTimerWait(node) {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (hasTimerPrimitive(node.expression) ||
          hasTimerPromiseFunction(node.expression))
      ) {
        const timerLine =
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1;
        if (/\/\/\s*real-timer-ok:\s*\S/.test(lines[timerLine - 1] ?? '')) {
          return true;
        }
      }
      return node.getChildren(sourceFile).some(hasMarkedTimerWait);
    }

    /** @param {import('typescript').Node} node @returns {boolean} */
    function isFakeTimerTest(node) {
      let current = node.parent;
      while (current !== undefined) {
        if (
          ts.isCallExpression(current) &&
          current.arguments.some(
            (argument) => argument.pos <= node.pos && argument.end >= node.end,
          )
        ) {
          const callback = current.arguments.find(
            (argument) =>
              ts.isArrowFunction(argument) || ts.isFunctionExpression(argument),
          );
          const callee = current.expression;
          const name = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee)
              ? callee.name.text
              : '';
          if (
            (name === 'it' || name === 'test') &&
            callback !== undefined &&
            containsFakeTimerSetupBefore(callback, node)
          ) {
            return true;
          }
        }
        current = current.parent;
      }
      return false;
    }

    /**
     * @param {import('typescript').Node} callback
     * @param {import('typescript').Node} awaitedNode
     * @returns {boolean}
     */
    function containsFakeTimerSetupBefore(callback, awaitedNode) {
      const awaitedPosition = awaitedNode.getStart(sourceFile);
      /** @param {import('typescript').Node} node @returns {boolean} */
      function containsSetup(node, root = true) {
        if (!root && ts.isFunctionLike(node)) return false;
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          if (
            node.getStart(sourceFile) < awaitedPosition &&
            ts.isIdentifier(callee) &&
            callee.text === 'withFakeTimers'
          ) {
            return true;
          }
          if (
            node.getStart(sourceFile) < awaitedPosition &&
            ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === 'jest' &&
            callee.name.text === 'useFakeTimers'
          ) {
            return true;
          }
        }
        return node
          .getChildren(sourceFile)
          .some((child) => containsSetup(child, false));
      }
      return containsSetup(callback);
    }

    /** @param {import('typescript').Node} node */
    function checkTimerWait(node) {
      if (
        ts.isAwaitExpression(node) &&
        containsTimerWait(node.expression) &&
        !isFakeTimerTest(node)
      ) {
        const line =
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1;
        const lineText = lines[line - 1] ?? '';
        const previousLine = lines[line - 2] ?? '';
        if (
          !/\/\/\s*real-timer-ok:\s*\S/.test(lineText) &&
          !/\/\/\s*real-timer-ok:\s*\S/.test(previousLine) &&
          !hasMarkedTimerWait(node.expression)
        ) {
          fail(
            `${relativePath}:${line} awaits a real timer; use a gate or fake timers, or add an inline // real-timer-ok: reason comment`,
          );
        }
      }
      node.forEachChild(checkTimerWait);
    }
    checkTimerWait(sourceFile);

    for (const match of source.matchAll(/pg_sleep\s*\(/gi)) {
      const line = source.slice(0, match.index).split(/\r?\n/).length;
      const lines = source.split(/\r?\n/);
      const lineText = lines[line - 1] ?? '';
      const previousLine = lines[line - 2] ?? '';
      if (
        !/\/\/\s*real-timer-ok:\s*\S/.test(lineText) &&
        !/\/\/\s*real-timer-ok:\s*\S/.test(previousLine) &&
        !/\/\*\s*real-timer-ok:\s*\S/.test(lineText)
      ) {
        fail(
          `${relativePath}:${line} uses pg_sleep; use a database event or add an inline // real-timer-ok: reason comment`,
        );
      }
    }
  }

  /** @param {string} message */
  function fail(message) {
    failures.push(message);
  }

  const catalogPaths = [
    'operation-catalog.ts',
    'operation-catalog-writing.ts',
    'operation-catalog-speaking.ts',
  ].map((file) => join(root, 'src', 'catalog', 'operations', file));
  const catalogPath = catalogPaths[0];
  if (!virtual || sourceFiles.includes(catalogPath)) {
    const catalog = catalogPaths
      .filter((path) => !virtual || sourceFiles.includes(path))
      .map((path) => sourceText(path))
      .join('\n');
    const expectedPaths = [
      '/v1/ielts/writing/task1/grade',
      '/v1/ielts/writing/task2/grade',
      '/v1/ielts/speaking/grading',
      '/v1/ielts/speaking/grading-json',
      '/v2/ielts/writing/task1/grade',
      '/v2/ielts/writing/task2/grade',
      '/v2/ielts/writing/micro-exercises',
      '/v2/ielts/writing/micro-exercises/retained',
      '/v2/ielts/writing/practice-sessions/{session_id}/micro-exercises',
      '/v2/ielts/writing/long-writing-exercises',
      '/v2/ielts/writing/micro-exercises/grade',
      '/v2/ielts/writing/practice-exercises/{exercise_id}/grades',
      '/v2/ielts/writing/progress-insights',
      '/v2/ielts/speaking/questions/grade',
      '/v2/ielts/speaking/parts/grade',
      '/v2/ielts/speaking/tests/grade',
      '/v2/ielts/speaking/responses/{response_id}',
      '/v2/ielts/speaking/parts/{part_result_id}',
      '/v2/ielts/speaking/tests/{test_id}',
    ];

    for (const path of expectedPaths) {
      if (!catalog.includes(path)) {
        fail(`operation catalog is missing ${path}`);
      }
    }

    if (
      (catalog.match(/timeoutMs:\s*\d/g) ?? []).length !== expectedPaths.length
    ) {
      fail('every initial operation must declare exactly one timeoutMs');
    }
  }

  const downstreamDirectory = join(root, 'src', 'downstream');
  for (const file of sourceFiles.filter((file) =>
    file.startsWith(`${downstreamDirectory}${sep}`),
  )) {
    if (file.endsWith('.spec.ts')) {
      continue;
    }

    const source = sourceText(file);
    if (/https?:\/\//i.test(source)) {
      fail(
        `${relative(root, file)} contains a host literal; use trusted downstream configuration`,
      );
    }
  }

  // AGENTS.md: downstream adapters are pure mappers, and the dispatcher owns
  // hosts, timeouts, cancellation, tokens, and error translation. The host
  // literal check above is one face of that; these are the others. Each entry is
  // a thing a pure mapper never needs, named by the reason a reader is given.
  // Module specifiers are matched whole, so a relative `./client` never trips a
  // package name.
  // shortcut: this reads syntax, not types, so an alias such as `const f = fetch`
  // or a renamed `console` slips through. Reach for the type checker only if an
  // alias ever shows up in review.
  /** @type {ReadonlyArray<{ category: string, pattern: RegExp }>} */
  const DOWNSTREAM_FORBIDDEN_MODULES = [
    {
      category: 'network client',
      pattern:
        /^(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:\/promises)?)$|^(?:undici|axios|got|ky|node-fetch|cross-fetch|superagent|ws|@nestjs\/axios|@nestjs\/microservices|@grpc\/.+)$/,
    },
    {
      // Files count as storage; an `infrastructure` folder of any module is where
      // a repository or client lives, and `persistence` and `secrets` build them.
      category: 'persistence or storage',
      pattern:
        /^(?:node:)?fs(?:\/promises)?$|^(?:pg|pg-.+|ioredis|redis|@redis\/.+|@prisma\/.+|@prisma-client\/.+|@aws-sdk\/.+|@smithy\/.+)$|^@\/modules\/(?:persistence|secrets)(?:\/|$)|\/infrastructure(?:\/|$)/,
    },
    {
      category: 'the environment',
      pattern: /^@nestjs\/config$|^@\/config(?:\/|$)/,
    },
    {
      category: 'logging',
      pattern: /^(?:pino|winston|bunyan|log4js|loglevel|consola|debug)$/,
    },
  ];

  /** Names that make a file a logger when imported from the Nest core package. */
  const DOWNSTREAM_NEST_LOGGERS = new Set([
    'Logger',
    'ConsoleLogger',
    'LoggerService',
  ]);

  /** Runtimes that expose the process environment as a property named `env`. */
  const DOWNSTREAM_ENVIRONMENT_HOLDERS = new Set(['process', 'Bun', 'Deno']);

  /** @type {ReadonlySet<string>} */
  const DOWNSTREAM_NETWORK_GLOBALS = new Set([
    'XMLHttpRequest',
    'WebSocket',
    'EventSource',
  ]);

  /** What a downstream adapter is told when it breaks the rule, per category. */
  /** @type {Readonly<Record<string, string>>} */
  const DOWNSTREAM_PURITY_REASON = {
    'network client':
      'the dispatcher owns hosts, timeouts, and every network client',
    'persistence or storage':
      'durable state is reached through application ports, never from a mapper',
    'the environment':
      'configuration reaches it as an argument from the dispatcher, never from the process',
    logging:
      'the dispatcher translates errors and owns telemetry, so a mapper returns or throws instead',
  };

  /** @param {import('typescript').Expression} expression @returns {boolean} */
  function isEnvironmentHolder(expression) {
    return (
      ts.isIdentifier(expression) &&
      DOWNSTREAM_ENVIRONMENT_HOLDERS.has(expression.text)
    );
  }

  /** @param {import('typescript').Node} node @returns {string | undefined} */
  function moduleSpecifierOf(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      return node.moduleSpecifier.text;
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      return node.moduleReference.expression.text;
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const [argument] = node.arguments;
      const isLoader =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require');
      if (
        isLoader &&
        argument !== undefined &&
        ts.isStringLiteralLike(argument)
      ) {
        return argument.text;
      }
    }
    return undefined;
  }

  /**
   * What in one downstream source file a pure mapper must not do.
   * @param {import('typescript').SourceFile} sourceFile
   * @returns {Array<{ line: number, category: string, detail: string }>}
   */
  function downstreamImpurities(sourceFile) {
    /** @type {Array<{ line: number, category: string, detail: string }>} */
    const found = [];
    /** @param {import('typescript').Node} node @param {string} category @param {string} detail */
    function report(node, category, detail) {
      const line =
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1;
      found.push({ line, category, detail });
    }

    /** @param {import('typescript').Node} node */
    function visit(node) {
      const specifier = moduleSpecifierOf(node);
      if (specifier !== undefined) {
        const entry = DOWNSTREAM_FORBIDDEN_MODULES.find(({ pattern }) =>
          pattern.test(specifier),
        );
        if (entry !== undefined) {
          report(node, entry.category, `imports '${specifier}'`);
        }
      }

      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (ts.isIdentifier(callee) && callee.text === 'fetch') {
          report(node, 'network client', 'calls fetch');
        }
        if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === 'globalThis' &&
          callee.name.text === 'fetch'
        ) {
          report(node, 'network client', 'calls globalThis.fetch');
        }
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        DOWNSTREAM_NETWORK_GLOBALS.has(node.expression.text)
      ) {
        report(node, 'network client', `constructs ${node.expression.text}`);
      }

      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'env' &&
        isEnvironmentHolder(node.expression)
      ) {
        report(
          node,
          'the environment',
          `reads ${node.expression.getText()}.env`,
        );
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === 'env' &&
        isEnvironmentHolder(node.expression)
      ) {
        report(
          node,
          'the environment',
          `reads ${node.expression.getText()}['env']`,
        );
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'env' &&
        ts.isMetaProperty(node.expression) &&
        node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
      ) {
        report(node, 'the environment', 'reads import.meta.env');
      }
      if (
        ts.isImportDeclaration(node) &&
        moduleSpecifierOf(node) === '@nestjs/common' &&
        node.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const element of node.importClause.namedBindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (DOWNSTREAM_NEST_LOGGERS.has(imported)) {
            report(
              element,
              'logging',
              `imports ${imported} from '@nestjs/common'`,
            );
          }
        }
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === 'console' ||
          (node.expression.text === 'process' &&
            (node.name.text === 'stdout' || node.name.text === 'stderr')))
      ) {
        report(
          node,
          'logging',
          `writes through ${node.expression.text}.${node.name.text}`,
        );
      }
      // `const { env } = process` takes the environment without naming `.env`.
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer !== undefined &&
        isEnvironmentHolder(node.initializer) &&
        node.name.elements.some(
          (element) =>
            (element.propertyName ?? element.name).getText() === 'env',
        )
      ) {
        report(node, 'the environment', 'destructures env from the process');
      }

      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return found;
  }

  for (const file of sourceFiles.filter((file) =>
    file.startsWith(`${downstreamDirectory}${sep}`),
  )) {
    if (file.endsWith('.spec.ts')) {
      continue;
    }

    const sourceFile = ts.createSourceFile(
      file,
      sourceText(file),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const { line, category, detail } of downstreamImpurities(sourceFile)) {
      fail(
        `${relative(root, file)}:${line} ${detail} (${category}); a downstream adapter is a pure mapper, so ${DOWNSTREAM_PURITY_REASON[category]}`,
      );
    }
  }

  const configurationDirectory = join(srcDirectory, 'config');
  const cliDirectory = join(srcDirectory, 'cli');
  const postgresPoolFactoryPath = join(
    srcDirectory,
    'common',
    'postgres',
    'postgres-pool.ts',
  );
  for (const file of sourceFiles) {
    if (
      file.endsWith('.spec.ts') ||
      file.startsWith(configurationDirectory) ||
      file.startsWith(cliDirectory)
    ) {
      continue;
    }

    const source = sourceText(file);
    if (/\bprocess\.env\b/.test(source)) {
      fail(
        `${relative(root, file)} reads process.env outside the configuration boundary; inject validated configuration instead`,
      );
    }
  }

  for (const file of sourceFiles) {
    if (file.endsWith('.spec.ts') || file === postgresPoolFactoryPath) {
      continue;
    }

    const source = sourceText(file);
    const importsPgPool =
      /\bimport\s*\{[^}]*\bPool\b(?:\s+as\s+\w+)?[^}]*\}\s*from\s*['"]pg['"]/.test(
        source,
      ) || /\bimport\s+(?:\*\s+as\s+\w+|\w+)\s+from\s*['"]pg['"]/.test(source);
    if (importsPgPool && /\bnew\s+(?:\w+\.)?\w*Pool\s*\(/.test(source)) {
      fail(
        `${relative(root, file)} constructs a PostgreSQL pool directly; use createPostgresPool so every pool observes connection errors`,
      );
    }
  }

  // Prisma types never reach application or domain code: infrastructure maps
  // rows to the port types those layers already speak, and a repository is the
  // only place a Prisma model belongs. Matching the specifier here rather than
  // in dependency-cruiser is deliberate - the generated client is written outside
  // `src/`, so dependency-cruiser never reads it as a module edge.
  //
  // `src/modules/persistence` is not exempt as a module: its `infrastructure`
  // folder builds the shared clients and may import the generated client, and
  // its `public` facade re-exports from there without naming the client itself.
  // Static imports, re-exports, dynamic `import()`, and `require()` all count,
  // and so does a spec outside infrastructure.
  const PRISMA_CLIENT_SPECIFIER =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"]@prisma-client\//;

  // A `testing/` folder holds test doubles, which production code cannot import
  // (`no-test-helpers-in-production-code`), so naming the client's type there
  // does not carry Prisma into a layer.
  for (const file of sourceFiles) {
    const segments = file.split(sep);
    if (segments.includes('infrastructure') || segments.includes('testing')) {
      continue;
    }

    if (PRISMA_CLIENT_SPECIFIER.test(sourceText(file))) {
      fail(
        `${relative(root, file)} imports the generated Prisma client; only infrastructure may, because Prisma types stay inside the persistence layer (ADR-0088)`,
      );
    }
  }

  // #1018: the Kysely evaluation must not leak its query builder or generated
  // types beyond an infrastructure adapter. Specs beside those adapters may
  // assert the compiled query.
  const KYSELY_SPECIFIER =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](?:kysely(?:\/[^'"]*)?|@kysely-types\/)/;

  for (const file of sourceFiles) {
    const segments = file.split(sep);
    if (
      segments.includes('infrastructure') ||
      segments.includes('testing') ||
      file.endsWith('.spec.ts')
    ) {
      continue;
    }

    if (KYSELY_SPECIFIER.test(sourceText(file))) {
      fail(
        `${relative(root, file)} imports Kysely outside infrastructure; keep the #1018 query builder behind an infrastructure adapter (ADR-0090)`,
      );
    }
  }

  const secretsInfrastructureDirectory = join(
    srcDirectory,
    'modules',
    'secrets',
    'infrastructure',
  );
  const secretsModulePath = join(
    srcDirectory,
    'modules',
    'secrets',
    'secrets.module.ts',
  );
  for (const file of sourceFiles) {
    if (
      file.endsWith('.spec.ts') ||
      file.startsWith(secretsInfrastructureDirectory) ||
      file.startsWith(configurationDirectory) ||
      file.startsWith(cliDirectory) ||
      file === secretsModulePath
    ) {
      continue;
    }

    const source = sourceText(file);
    if (/\bvault\b|AIHUB_RUNTIME_SECRETS_FILE/i.test(source)) {
      fail(
        `${relative(root, file)} contains Vault-specific infrastructure; keep it behind the runtime-secret provider`,
      );
    }
  }

  // Every request body reaches its operation's TypeBox contract through
  // `parseRequestBody`, so a `default` in a schema means the same thing on every
  // route. A controller that calls TypeBox itself skips that helper: `Value.Check`
  // alone drops the defaults, and `Value.Parse` alone converts before it asserts,
  // so a body of the wrong type would decode instead of being rejected.
  //
  // A call that is not body validation - a query, one nested field that answers
  // its own error code, a response envelope - stays, but only when it says why.
  // The marker is per call rather than per file on purpose: a file allowed one
  // such call would otherwise also be allowed to start validating a body beside
  // it, which is the gap this rule exists to close. The next line counts because
  // the formatter moves a trailing comment down onto its own line.
  const BODY_VALIDATION_MARKER = 'arch-check:';

  for (const file of sourceFiles) {
    if (
      file.endsWith('.spec.ts') ||
      !file.includes(`${sep}presentation${sep}`)
    ) {
      continue;
    }

    const lines = sourceText(file).split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!/\bValue\.(?:Check|Parse)\s*\(/.test(line)) {
        continue;
      }

      const markedOn = `${line}\n${lines[index + 1] ?? ''}`;
      if (markedOn.includes(BODY_VALIDATION_MARKER)) {
        continue;
      }

      fail(
        `${relative(root, file)}:${index + 1} calls TypeBox directly; route a request body through parseRequestBody, or, if this call is not body validation, mark it with "${BODY_VALIDATION_MARKER} <reason>"`,
      );
    }
  }

  // `isRecord` means one thing: the guard in `src/common/is-record.ts`. A local
  // declaration brings back the second meaning (one that accepts arrays) the
  // register's M10 row removed. Domain code may not import `src/common`, so a
  // domain copy, or any other that must stay, says why on its own line or the
  // line above, with the same marker the other rules use.
  const IS_RECORD_DECLARATION =
    /\b(?:function\s+isRecord\b|(?:const|let)\s+isRecord\s*[=:])/;
  const IS_RECORD_OWNER = join(srcDirectory, 'common', 'is-record.ts');

  for (const file of sourceFiles) {
    if (file.endsWith('.spec.ts') || file === IS_RECORD_OWNER) {
      continue;
    }

    const lines = sourceText(file).split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!IS_RECORD_DECLARATION.test(line)) {
        continue;
      }

      const markedOn = `${lines[index - 1] ?? ''}\n${line}`;
      if (markedOn.includes(BODY_VALIDATION_MARKER)) {
        continue;
      }

      fail(
        `${relative(root, file)}:${index + 1} declares its own isRecord; import it from '@/common/is-record', or mark the declaration with "${BODY_VALIDATION_MARKER} <reason>"`,
      );
    }
  }

  // The request-id pattern is stated once, in `src/contracts/response-meta.ts`
  // (#1422). A contract that spells the pattern out again brings back the copy
  // that can drift from the id `generateRequestId` mints, so it imports
  // `RequestIdSchema` or `ResponseMetaSchema` instead.
  const REQUEST_ID_PATTERN_LITERAL = 'req_[0-9A-HJKMNP-TV-Z]{26}';
  const REQUEST_ID_PATTERN_OWNER = join(
    srcDirectory,
    'contracts',
    'response-meta.ts',
  );

  const contractsDirectory = join(srcDirectory, 'contracts');
  for (const file of sourceFiles.filter((file) =>
    file.startsWith(`${contractsDirectory}${sep}`),
  )) {
    if (file.endsWith('.spec.ts') || file === REQUEST_ID_PATTERN_OWNER) {
      continue;
    }

    const lines = sourceText(file).split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!line.includes(REQUEST_ID_PATTERN_LITERAL)) {
        continue;
      }

      const markedOn = `${lines[index - 1] ?? ''}\n${line}`;
      if (markedOn.includes(BODY_VALIDATION_MARKER)) {
        continue;
      }

      fail(
        `${relative(root, file)}:${index + 1} restates the request-id pattern; import RequestIdSchema or ResponseMetaSchema from '@/contracts/response-meta', or mark the line with "${BODY_VALIDATION_MARKER} <reason>"`,
      );
    }
  }

  // #1828: domain is the innermost layer. A domain file that imports a
  // contract inverts the seam: contracts reach module code through public/,
  // so the reverse edge closes a cycle back into the same module's domain.
  for (const file of sourceFiles) {
    const relativePath = relative(root, file).replace(/\\/g, '/');
    if (!/\/domain\//.test(relativePath)) continue;
    const source = sourceText(file);
    const match = /from\s*['"]@\/contracts\//.exec(source);
    if (match === null) continue;
    const line = source.slice(0, match.index).split(/\r?\n/).length;
    fail(
      `${relativePath}:${line} imports a contract from domain; keep shared vocabulary in domain and let contracts re-export it through public/ (#1828)`,
    );
  }

  // #1827: presentation gets configuration from the Secrets-owned port. The
  // global appConfig token belongs to composition roots; a guard or controller
  // importing it bypasses the seam and re-couples presentation to config.
  for (const file of sourceFiles) {
    if (file.endsWith('.spec.ts')) continue;
    const relativePath = relative(root, file).replace(/\\/g, '/');
    if (!/\/presentation\//.test(relativePath)) continue;
    const source = sourceText(file);
    const match =
      /import\s*\{[^}]*\bappConfig\b[^}]*\}\s*from\s*['"]@\/config\/runtime-configuration['"]/.exec(
        source,
      );
    if (match === null) continue;
    const line = source.slice(0, match.index).split(/\r?\n/).length;
    fail(
      `${relativePath}:${line} imports appConfig in presentation; inject RUNTIME_PRESENTATION_CONFIGURATION from the Secrets port (#1827)`,
    );
  }

  // #1623: `replaceRuntimeConfiguration` replaces the process-wide validated
  // snapshot, so it belongs to test composition roots only. It shares its
  // module with production exports, which dependency-cruiser checks per file;
  // inspect the source to keep the function out of production code.
  const RUNTIME_CONFIGURATION_MODULE = 'src/config/runtime-configuration';
  const RUNTIME_REPLACEMENT = 'replaceRuntimeConfiguration';
  const RUNTIME_REPLACEMENT_REASON = `${RUNTIME_REPLACEMENT} replaces the process-wide validated snapshot and is for test composition roots only (#1623)`;

  /** @param {string} importer @param {string} specifier @returns {boolean} */
  function isRuntimeConfigurationSpecifier(importer, specifier) {
    let candidate;
    if (specifier.startsWith('@/')) {
      candidate = join(srcDirectory, specifier.slice(2));
    } else if (specifier.startsWith('.')) {
      candidate = join(dirname(importer), specifier);
    } else {
      return false;
    }
    return (
      relative(root, candidate)
        .replace(/\\/g, '/')
        .replace(/\.(?:ts|js)$/, '') === RUNTIME_CONFIGURATION_MODULE
    );
  }

  /** @param {import('typescript').SourceFile} sourceFile @param {import('typescript').Node} node @returns {number} */
  function sourceLine(sourceFile, node) {
    return (
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
      1
    );
  }

  for (const file of sourceFiles) {
    const relativePath = relative(root, file).replace(/\\/g, '/');
    if (
      !relativePath.startsWith('src/') ||
      file.endsWith('.spec.ts') ||
      file === join(srcDirectory, 'config', 'runtime-configuration.ts') ||
      !mayName(sourceText(file), 'runtime-configuration', RUNTIME_REPLACEMENT)
    ) {
      continue;
    }

    const sourceFile = ts.createSourceFile(
      file,
      sourceText(file),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    let hasLocalReplacementDeclaration = false;
    /** @param {import('typescript').Node} node */
    function inspectLocalReplacementDeclaration(node) {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isVariableDeclaration(node) ||
          ts.isParameter(node)) &&
        node.name !== undefined &&
        ts.isIdentifier(node.name) &&
        node.name.text === RUNTIME_REPLACEMENT
      ) {
        hasLocalReplacementDeclaration = true;
      }
      ts.forEachChild(node, inspectLocalReplacementDeclaration);
    }
    inspectLocalReplacementDeclaration(sourceFile);

    for (const statement of sourceFile.statements) {
      const specifier = moduleSpecifierOf(statement);
      if (
        specifier === undefined ||
        !isRuntimeConfigurationSpecifier(file, specifier)
      ) {
        continue;
      }

      if (ts.isImportDeclaration(statement)) {
        if (statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword)
          continue;
        const bindings = statement.importClause?.namedBindings;
        if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
          fail(
            `${relativePath}:${sourceLine(sourceFile, bindings)} imports the runtime configuration module as a namespace, which exposes ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
          );
        }
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (
              !element.isTypeOnly &&
              (element.propertyName ?? element.name).text ===
                RUNTIME_REPLACEMENT
            ) {
              fail(
                `${relativePath}:${sourceLine(sourceFile, element)} imports ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
              );
            }
          }
        }
      }

      if (ts.isImportEqualsDeclaration(statement)) {
        fail(
          `${relativePath}:${sourceLine(sourceFile, statement)} imports the runtime configuration module as a whole, which exposes ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
        );
      }

      if (ts.isExportDeclaration(statement)) {
        if (statement.isTypeOnly) continue;
        if (statement.exportClause === undefined) {
          fail(
            `${relativePath}:${sourceLine(sourceFile, statement)} re-exports the runtime configuration module with export *, which exposes ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
          );
        } else if (ts.isNamespaceExport(statement.exportClause)) {
          fail(
            `${relativePath}:${sourceLine(sourceFile, statement)} re-exports the runtime configuration module as a namespace, which exposes ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
          );
        } else if (ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            if (
              !element.isTypeOnly &&
              (element.propertyName ?? element.name).text ===
                RUNTIME_REPLACEMENT
            ) {
              fail(
                `${relativePath}:${sourceLine(sourceFile, element)} re-exports ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
              );
            }
          }
        }
      }
    }

    /** @param {import('typescript').Node} node */
    function visitRuntimeConfigurationUsage(node) {
      if (ts.isCallExpression(node)) {
        const specifier = moduleSpecifierOf(node);
        if (
          specifier !== undefined &&
          isRuntimeConfigurationSpecifier(file, specifier)
        ) {
          fail(
            `${relativePath}:${sourceLine(sourceFile, node)} loads the runtime configuration module dynamically, which exposes ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
          );
        }
        if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === RUNTIME_REPLACEMENT &&
          !hasLocalReplacementDeclaration
        ) {
          fail(
            `${relativePath}:${sourceLine(sourceFile, node)} calls ${RUNTIME_REPLACEMENT}; ${RUNTIME_REPLACEMENT_REASON}`,
          );
        }
      }
      ts.forEachChild(node, visitRuntimeConfigurationUsage);
    }
    visitRuntimeConfigurationUsage(sourceFile);
  }

  const QUERY_VALIDATION_MARKER = 'arch-check:';

  /** @param {import('typescript').SourceFile} sourceFile @param {import('typescript').Node} node @param {string[]} lines */
  function hasQueryValidationMarker(sourceFile, node, lines) {
    const line = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    ).line;
    return `${lines[line] ?? ''}\n${lines[line + 1] ?? ''}`.includes(
      QUERY_VALIDATION_MARKER,
    );
  }

  const RAW_SQL_METHODS = new Set(['$queryRawUnsafe', '$executeRawUnsafe']);
  const RAW_SQL_MARKER = /(?:^|\s)(?:\/\/|\/\*|\*)\s*arch-check:\s*\S/;

  /** @param {import('typescript').CallExpression} call */
  function rawSqlMethodName(call) {
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      return RAW_SQL_METHODS.has(callee.name.text)
        ? callee.name.text
        : undefined;
    }
    if (
      ts.isElementAccessExpression(callee) &&
      callee.argumentExpression !== undefined &&
      ts.isStringLiteralLike(callee.argumentExpression)
    ) {
      return RAW_SQL_METHODS.has(callee.argumentExpression.text)
        ? callee.argumentExpression.text
        : undefined;
    }
    return undefined;
  }

  /**
   * A raw SQL method used without being called directly: destructured, passed
   * on, or reached through `.bind`, `.call` or `.apply`. Such a use hides the
   * SQL argument from the call check, so it needs its own reason.
   * @param {import('typescript').Node} node
   */
  function rawSqlReferenceName(node) {
    if (
      node.parent !== undefined &&
      ts.isCallExpression(node.parent) &&
      node.parent.expression === node
    ) {
      return undefined;
    }
    if (ts.isPropertyAccessExpression(node)) {
      return RAW_SQL_METHODS.has(node.name.text) ? node.name.text : undefined;
    }
    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression !== undefined &&
      ts.isStringLiteralLike(node.argumentExpression)
    ) {
      return RAW_SQL_METHODS.has(node.argumentExpression.text)
        ? node.argumentExpression.text
        : undefined;
    }
    if (ts.isBindingElement(node)) {
      const name = node.propertyName ?? node.name;
      return (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) &&
        RAW_SQL_METHODS.has(name.text)
        ? name.text
        : undefined;
    }
    return undefined;
  }

  /** @param {import('typescript').Node} node */
  function sqlLexicalScope(node) {
    let current = node;
    while (
      current.parent !== undefined &&
      !ts.isSourceFile(current) &&
      !ts.isBlock(current) &&
      !isFunctionLikeNode(current)
    ) {
      current = current.parent;
    }
    return current;
  }

  /** @param {import('typescript').SourceFile} sourceFile */
  function sqlConstDeclarations(sourceFile) {
    /** @type {Map<import('typescript').Node, Map<string, import('typescript').VariableDeclaration[]>>} */
    const declarationsByScope = new Map();

    /** @param {import('typescript').Node} node */
    function visit(node) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0
      ) {
        const scope = sqlLexicalScope(node);
        let declarations = declarationsByScope.get(scope);
        if (declarations === undefined) {
          declarations = new Map();
          declarationsByScope.set(scope, declarations);
        }
        const matches = declarations.get(node.name.text) ?? [];
        matches.push(node);
        declarations.set(node.name.text, matches);
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    return declarationsByScope;
  }

  /** @param {import('typescript').Node} node @param {string} name @param {Map<import('typescript').Node, Map<string, import('typescript').VariableDeclaration[]>>} declarationsByScope */
  function sqlConstDeclaration(node, name, declarationsByScope) {
    let scope = /** @type {import('typescript').Node | undefined} */ (
      sqlLexicalScope(node)
    );
    while (scope !== undefined) {
      const declarations = declarationsByScope.get(scope)?.get(name);
      if (declarations !== undefined) {
        return declarations.length === 1 ? declarations[0] : undefined;
      }
      scope =
        scope.parent === undefined ? undefined : sqlLexicalScope(scope.parent);
    }
    return undefined;
  }

  /**
   * The one list of SQL fragment builders a query may interpolate: a closed set
   * of reviewed predicates (a WHERE filter, a sort column). A template literal
   * passes only when each `${}` is static or a call to one of these, imported
   * from the module named here. Add a builder here after reviewing it; a
   * request value never reaches a fragment through its static arguments.
   */
  const SQL_FRAGMENT_ALLOWLIST = [
    { name: 'billableRequestSql', module: 'billable-request-sql' },
    { name: 'jobColumns', module: 'speaking-grading-job-columns' },
  ];

  /** @param {import('typescript').SourceFile} sourceFile */
  function sqlNamedImports(sourceFile) {
    /** @type {Map<string, { name: string, specifier: string }>} */
    const imports = new Map();
    for (const statement of sourceFile.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      ) {
        continue;
      }
      const bindings = statement.importClause?.namedBindings;
      if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        imports.set(element.name.text, {
          name: (element.propertyName ?? element.name).text,
          specifier: statement.moduleSpecifier.text,
        });
      }
    }
    return imports;
  }

  /** @param {import('typescript').Expression} expression @param {{ declarations: Map<import('typescript').Node, Map<string, import('typescript').VariableDeclaration[]>>, imports: Map<string, { name: string, specifier: string }> }} context */
  function isAllowlistedSqlFragment(expression, context) {
    if (!ts.isCallExpression(expression)) return false;
    if (!ts.isIdentifier(expression.expression)) return false;
    const imported = context.imports.get(expression.expression.text);
    if (imported === undefined) return false;
    const base = imported.specifier.split('/').at(-1);
    return (
      SQL_FRAGMENT_ALLOWLIST.some(
        (fragment) =>
          fragment.name === imported.name && fragment.module === base,
      ) &&
      expression.arguments.every(
        (argument) =>
          ts.isStringLiteralLike(argument) || ts.isNumericLiteral(argument),
      )
    );
  }

  /** @param {import('typescript').Expression} expression @param {{ declarations: Map<import('typescript').Node, Map<string, import('typescript').VariableDeclaration[]>>, imports: Map<string, { name: string, specifier: string }> }} context @param {Set<import('typescript').VariableDeclaration>} seen @returns {boolean} */
  function isStaticSqlExpression(expression, context, seen = new Set()) {
    const declarationsByScope = context.declarations;
    let value = expression;
    while (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isTypeAssertionExpression(value) ||
      ts.isNonNullExpression(value) ||
      ts.isSatisfiesExpression(value)
    ) {
      value = value.expression;
    }

    if (ts.isStringLiteralLike(value)) {
      return true;
    }
    if (ts.isTemplateExpression(value)) {
      return value.templateSpans.every(
        (span) =>
          isAllowlistedSqlFragment(span.expression, context) ||
          isStaticSqlExpression(span.expression, context, seen),
      );
    }
    if (!ts.isIdentifier(value)) {
      return false;
    }

    const declaration = sqlConstDeclaration(
      value,
      value.text,
      declarationsByScope,
    );
    if (declaration?.initializer === undefined || seen.has(declaration)) {
      return false;
    }
    seen.add(declaration);
    // The @returns above keeps tsgolint from inferring `any` through the
    // threaded context union; the value is always boolean.
    return /** @type {boolean} */ (
      isStaticSqlExpression(declaration.initializer, context, seen)
    );
  }

  /** @param {import('typescript').SourceFile} sourceFile @param {import('typescript').Node} node @param {string[]} lines */
  function hasRawSqlMarker(sourceFile, node, lines) {
    const line = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    ).line;
    return [lines[line - 1], lines[line], lines[line + 1]].some(
      (candidate) => candidate !== undefined && RAW_SQL_MARKER.test(candidate),
    );
  }

  for (const file of sourceFiles) {
    if (file.endsWith('.spec.ts')) continue;

    const source = sourceText(file);
    if (!mayName(source, ...RAW_SQL_METHODS)) continue;
    const sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const lines = source.split(/\r?\n/);
    const sqlContext = {
      declarations: sqlConstDeclarations(sourceFile),
      imports: sqlNamedImports(sourceFile),
    };

    /** @param {import('typescript').Node} node */
    function visit(node) {
      if (ts.isCallExpression(node)) {
        const method = rawSqlMethodName(node);
        const query = node.arguments[0];
        if (
          method !== undefined &&
          query !== undefined &&
          !isStaticSqlExpression(query, sqlContext) &&
          !hasRawSqlMarker(sourceFile, node, lines)
        ) {
          const line =
            sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
              .line + 1;
          fail(
            `${relative(root, file)}:${line} passes dynamic SQL to ${method}; use a static SQL literal with bound values, or mark the call with "arch-check: <reason>"`,
          );
        }
      }
      const reference = rawSqlReferenceName(node);
      if (
        reference !== undefined &&
        !hasRawSqlMarker(sourceFile, node, lines)
      ) {
        const line =
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1;
        fail(
          `${relative(root, file)}:${line} references ${reference} without calling it; call it directly with static SQL, or mark the line with "arch-check: <reason>"`,
        );
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
  }

  /** @param {import('typescript').Node} node @returns {node is import('typescript').CallExpression} */
  function isParseRequestQueryCall(node) {
    return (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'parseRequestQuery'
    );
  }

  /** @param {import('typescript').Node} node */
  function isDirectlyPassedToQueryHelper(node) {
    let argument = node;
    while (ts.isParenthesizedExpression(argument.parent)) {
      argument = argument.parent;
    }

    const call = argument.parent;
    return isParseRequestQueryCall(call) && call.arguments[1] === argument;
  }

  /** @param {import('typescript').ParameterDeclaration} parameter */
  function queryDecorator(parameter) {
    const decorators = ts.canHaveDecorators(parameter)
      ? (ts.getDecorators(parameter) ?? [])
      : [];

    for (const decorator of decorators) {
      const expression = decorator.expression;
      if (
        ts.isCallExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text === 'Query'
      ) {
        return {
          decorator,
          isWholeQuery: expression.arguments.length === 0,
        };
      }
      if (ts.isIdentifier(expression) && expression.text === 'Query') {
        return { decorator, isWholeQuery: false };
      }
    }

    return undefined;
  }

  /** @param {import('typescript').Node} node @returns {node is import('typescript').FunctionLikeDeclaration} */
  function isFunctionLikeNode(node) {
    return (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    );
  }

  /** @param {import('typescript').ParameterDeclaration} parameter */
  function queryParameterIsValidated(parameter) {
    if (!ts.isIdentifier(parameter.name)) {
      return false;
    }
    /** @type {import('typescript').Identifier} */
    const parameterName = parameter.name;

    let owner = /** @type {import('typescript').Node | undefined} */ (
      parameter.parent
    );
    while (owner !== undefined && !isFunctionLikeNode(owner)) {
      owner = owner.parent;
    }
    if (owner === undefined || !isFunctionLikeNode(owner)) {
      return false;
    }
    /** @type {import('typescript').FunctionLikeDeclaration} */
    const ownerFn = owner;
    if (ownerFn.body === undefined) {
      return false;
    }

    let isValidated = false;
    /** @param {import('typescript').Node} node */
    function visit(node) {
      if (node !== ownerFn.body && isFunctionLikeNode(node)) {
        return;
      }
      if (
        isParseRequestQueryCall(node) &&
        node.arguments[1] !== undefined &&
        ts.isIdentifier(node.arguments[1]) &&
        node.arguments[1].text === parameterName.text
      ) {
        isValidated = true;
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(ownerFn.body);
    return isValidated;
  }

  for (const file of sourceFiles) {
    if (file.endsWith('.spec.ts') || !file.endsWith('.controller.ts')) {
      continue;
    }

    const source = sourceText(file);
    const sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const lines = source.split(/\r?\n/);

    /** @param {import('typescript').Node} node */
    function visit(node) {
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'query' &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'request' &&
        !isDirectlyPassedToQueryHelper(node) &&
        !hasQueryValidationMarker(sourceFile, node, lines)
      ) {
        const line =
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1;
        fail(
          `${relative(root, file)}:${line} reads request.query outside parseRequestQuery; pass it as the raw argument or mark it with "${QUERY_VALIDATION_MARKER} <reason>"`,
        );
      }

      if (node.kind === ts.SyntaxKind.Parameter) {
        const query = queryDecorator(
          /** @type {import('typescript').ParameterDeclaration} */ (node),
        );
        const isValidated =
          query?.isWholeQuery === true &&
          queryParameterIsValidated(
            /** @type {import('typescript').ParameterDeclaration} */ (node),
          );
        if (
          query !== undefined &&
          !isValidated &&
          !hasQueryValidationMarker(sourceFile, query.decorator, lines)
        ) {
          const line =
            sourceFile.getLineAndCharacterOfPosition(
              query.decorator.getStart(sourceFile),
            ).line + 1;
          fail(
            `${relative(root, file)}:${line} uses @Query without validating the whole query through parseRequestQuery; use @Query() with the helper or mark it with "${QUERY_VALIDATION_MARKER} <reason>"`,
          );
        }
      }

      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
  }

  // #785 / ADR-0109: request-serving persistence opens its transactions through
  // `organizationTransaction` (Identity: `identityTransaction`), which declares
  // the Organization to PostgreSQL from an explicit argument before any
  // repository statement runs. A direct `transaction` in infrastructure
  // bypasses that seam and would silently see no rows under fail-closed RLS.
  // The files in architecture-allowlists.mjs are the only ones that may open
  // one, each for the reason given; a new repository is checked by default.
  {
    for (const file of sourceFiles) {
      if (file.endsWith('.spec.ts')) continue;
      const relativePath = relative(root, file).replace(/\\/g, '/');
      if (!/^src\/modules\/[^/]+\/.*\/?infrastructure\//.test(relativePath)) {
        continue;
      }
      if (DIRECT_TRANSACTION_ALLOWED.has(relativePath)) continue;
      if (/(?<!this)\.transaction\s*\(/.test(sourceText(file))) {
        fail(
          `${relativePath} opens a transaction directly; use organizationTransaction (Identity: identityTransaction) from the shared seam so the Organization is declared inside the transaction (#785)`,
        );
      }
    }
  }

  // #785 / ADR-0109: a statement an Identity repository runs on its own client
  // (`this.client`) runs outside any transaction, so it never declares the
  // Organization and would see no rows under fail-closed RLS. A request-serving
  // statement goes through `identityTransaction(this.client, organizationId, ...)`
  // and runs on the transaction it hands over. The files in
  // architecture-allowlists.mjs are the only ones that may use `this.client`
  // directly, each for the reason given. A local
  // alias of the client is the same escape, so receivers are resolved from
  // variable declarations before the statement patterns are matched. A class
  // field or a client passed through a function call is not resolved here; the
  // coverage spec in `src/modules/persistence` is the behavioural check.
  /** @param {string} source @returns {string[]} */
  function ownIdentityClientReceivers(source) {
    const sourceFile = ts.createSourceFile(
      'identity-repository.ts',
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    /** @type {Array<[string, import('typescript').Expression]>} */
    const bindings = [];
    /** @param {import('typescript').Node} node */
    function visit(node) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined
      ) {
        bindings.push([node.name.text, node.initializer]);
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);

    const receivers = new Set(['this.client']);
    let added = true;
    while (added) {
      added = false;
      for (const [name, initializer] of bindings) {
        if (receivers.has(name)) continue;
        const isOwnClient =
          initializer.getText(sourceFile).replace(/\s/g, '') === 'this.client';
        const isAlias =
          ts.isIdentifier(initializer) && receivers.has(initializer.text);
        if (!isOwnClient && !isAlias) continue;
        receivers.add(name);
        added = true;
      }
    }
    return [...receivers];
  }

  /**
   * @param {string[]} receivers
   * @returns {RegExp}
   */
  function unscopedIdentityClientPattern(receivers) {
    const names = receivers
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    return new RegExp(
      `\\bidentityRows\\(\\s*(?:${names})\\b` +
        `|\\b(?:${names})\\.\\$(?:query|execute)Raw` +
        `|\\b(?:${names})\\.[a-z]\\w*\\.(?:find\\w*|create\\w*|update\\w*|delete\\w*|count|upsert|aggregate|groupBy)\\s*\\(`,
    );
  }
  {
    for (const file of sourceFiles) {
      if (file.endsWith('.spec.ts')) continue;
      const relativePath = relative(root, file).replace(/\\/g, '/');
      if (!/^src\/modules\/identity\/.*\/infrastructure\//.test(relativePath)) {
        continue;
      }
      if (UNSCOPED_IDENTITY_CLIENT_ALLOWED.has(relativePath)) continue;
      const receivers = ownIdentityClientReceivers(sourceText(file));
      const unscopedIdentityClientUse =
        unscopedIdentityClientPattern(receivers);
      if (unscopedIdentityClientUse.test(sourceText(file))) {
        fail(
          `${relativePath} runs a statement on its own client outside a transaction; use identityTransaction(this.client, organizationId, ...) so the Organization is declared first (#785)`,
        );
      }
    }
  }

  // ADR-0054 / #784: every statement that stores a session takes a
  // SessionAdmission, and the second-factor check mints it. The one other way to
  // get one, `admitSessionContinuation`, skips that check because it continues a
  // session that already exists, so only the Refresh Token rotation may name it.
  // The type system cannot see who calls an exported function, so check the
  // source text.
  for (const file of sourceFiles) {
    if (file.endsWith('.spec.ts')) continue;
    const relativePath = relative(root, file).replace(/\\/g, '/');
    if (SESSION_CONTINUATION_USERS.has(relativePath)) continue;
    if (/\badmitSessionContinuation\b/.test(sourceText(file))) {
      fail(
        `${relativePath} names admitSessionContinuation, which stores a session without the second-factor check; only the Refresh Token rotation may continue a session this way (ADR-0054)`,
      );
    }
  }

  // ADR-0139: the package manager is Bun, and a child process that runs pnpm
  // against a Bun-installed `node_modules` breaks concurrent readers of it. Run
  // Node, `tsx` or dependency-cruiser through `process.execPath`, or a package
  // script through `bun run`.
  const retiredPackageManagerCall = /['"`]pnpm(?:\.cmd)?['"`]/;
  const issue225BenchmarkPath =
    'scripts/ops/dev-restart-benchmark/benchmark.mjs';
  const issue225BenchmarkReason =
    'arch-check: #225 requires the real pnpm dev command';
  const SCRIPT_ROOTS = ['scripts', 'src', 'test'];
  const SCRIPT_FILE = /\.(?:[cm]?js|ts)$/;
  const scriptFiles = virtual
    ? allFiles.filter(
        (file) =>
          SCRIPT_FILE.test(file) &&
          SCRIPT_ROOTS.some((directory) =>
            file.startsWith(join(root, directory) + sep),
          ),
      )
    : SCRIPT_ROOTS.flatMap((directory) =>
        readdirSync(join(root, directory), {
          recursive: true,
          withFileTypes: true,
        })
          .filter((entry) => entry.isFile() && SCRIPT_FILE.test(entry.name))
          .map((entry) => join(entry.parentPath, entry.name)),
      );
  for (const file of scriptFiles) {
    // This file holds the pattern above, which is itself such a literal.
    if (basename(file) === 'check-architecture.mjs') continue;
    const source = readSource(file);
    const relativePath = relative(root, file).replace(/\\/g, '/');
    const issue225Benchmark =
      relativePath === issue225BenchmarkPath &&
      source.includes(issue225BenchmarkReason);
    if (retiredPackageManagerCall.test(source) && !issue225Benchmark) {
      fail(
        `${relativePath} spawns pnpm; use process.execPath or 'bun run' (ADR-0139)`,
      );
    }
  }

  // #1345: a request-path Redis client states no offline queue, one retry, a
  // command timeout and no reconnect replay in one place, `createRedisClient`.
  // A client built by hand beside it carries whatever its author remembered;
  // the two rate limiters did, and silently replayed a mutating EVAL after a
  // reconnect. A constructor outside the factory says why on its line or the
  // line above, with the same marker the other rules use.
  //
  // The import is read, not assumed: `import { Redis as R } from 'ioredis'`
  // and `ioredis.Redis` construct the same client as `new Redis(`, so matching
  // the bare word would leave the obvious way around the rule open. An empty
  // marker is not a reason either.
  const REDIS_CONSTRUCTOR_OWNER = join(
    srcDirectory,
    'common',
    'redis',
    'create-redis-client.ts',
  );
  // `[^\S\r\n]` keeps the reason on the marker's own line: `\s` would let the
  // newline itself satisfy the gap and accept a bare `// arch-check:`.
  const REDIS_MARKER = /arch-check:[^\S\r\n]*\S/;

  for (const file of sourceFiles) {
    if (
      file.endsWith('.spec.ts') ||
      file === REDIS_CONSTRUCTOR_OWNER ||
      !mayName(sourceText(file), 'ioredis')
    ) {
      continue;
    }

    const sourceFile = ts.createSourceFile(
      file,
      sourceText(file),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    /** @type {Set<string>} local bindings of ioredis's Redis constructor */
    const redisConstructors = new Set();
    /** @type {Set<string>} local bindings of the ioredis namespace */
    const ioredisNamespaces = new Set();
    for (const statement of sourceFile.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== 'ioredis'
      ) {
        continue;
      }
      const clause = statement.importClause;
      if (
        clause === undefined ||
        clause.phaseModifier === ts.SyntaxKind.TypeKeyword
      ) {
        continue;
      }
      if (clause.name !== undefined) {
        redisConstructors.add(clause.name.text);
      }
      const bindings = clause.namedBindings;
      if (bindings === undefined) {
        continue;
      }
      if (ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if ((element.propertyName ?? element.name).text === 'Redis') {
            redisConstructors.add(element.name.text);
          }
        }
      } else if (ts.isNamespaceImport(bindings)) {
        ioredisNamespaces.add(bindings.name.text);
      }
    }
    if (redisConstructors.size === 0 && ioredisNamespaces.size === 0) {
      continue;
    }

    const lines = sourceText(file).split(/\r?\n/);

    /** @param {import('typescript').Node} node */
    const checkRedisConstructor = (node) => {
      if (ts.isNewExpression(node)) {
        const expression = node.expression;
        const isRedisConstructor =
          (ts.isIdentifier(expression) &&
            redisConstructors.has(expression.text)) ||
          (ts.isPropertyAccessExpression(expression) &&
            ts.isIdentifier(expression.expression) &&
            ioredisNamespaces.has(expression.expression.text) &&
            expression.name.text === 'Redis');
        if (isRedisConstructor) {
          const line = sourceFile.getLineAndCharacterOfPosition(
            node.getStart(sourceFile),
          ).line;
          const markedOn = `${lines[line - 1] ?? ''}\n${lines[line] ?? ''}`;
          if (!REDIS_MARKER.test(markedOn)) {
            fail(
              `${relative(root, file)}:${line + 1} constructs a Redis client directly; call createRedisClient from '@/common/redis/create-redis-client', or mark the line with "${BODY_VALIDATION_MARKER} <reason>" (#1345)`,
            );
          }
        }
      }
      ts.forEachChild(node, checkRedisConstructor);
    };
    checkRedisConstructor(sourceFile);
  }

  if (failures.length > 0) {
    return { failures, stoppedEarly: true };
  }

  // ADR-0106 / #674: an inner layer must not augment the web framework's
  // request type. dependency-cruiser cannot see `declare module`, so check the
  // source text directly.
  for (const layer of ['application', 'domain']) {
    for (const file of sourceFiles) {
      if (file.endsWith('.spec.ts')) continue;
      const relativePath = relative(root, file).replace(/\\/g, '/');
      if (!relativePath.includes(`/${layer}/`)) continue;
      const source = sourceText(file);
      if (/declare\s+module\s+['"]fastify['"]/.test(source)) {
        fail(
          `${relativePath} declares module 'fastify' from the ${layer} layer; move the augmentation to presentation/`,
        );
      }
    }
  }

  // ADR-0090 / #673: no `as unknown as <application-declared type>` cast in
  // infrastructure. Application ports stay free of Prisma-shaped concepts; a
  // transaction or client crosses the seam through a thin infrastructure adapter
  // instead of a compiler-forcing cast. Justified exceptions carry a comment and
  // are listed in architecture-allowlists.mjs.

  const applicationTypeNames = new Set();
  for (const file of sourceFiles) {
    const relativePath = relative(root, file).replace(/\\/g, '/');
    if (!relativePath.includes('/application/')) continue;
    const source = sourceText(file);
    for (const match of source.matchAll(
      /export\s+(?:type|interface)\s+(\w+)/g,
    )) {
      applicationTypeNames.add(match[1]);
    }
  }

  for (const file of sourceFiles) {
    const relativePath = relative(root, file).replace(/\\/g, '/');
    if (!relativePath.includes('/infrastructure/')) continue;
    if (file.endsWith('.spec.ts')) continue;
    const source = sourceText(file);
    for (const match of source.matchAll(/as\s+unknown\s+as\s+(\w+)/g)) {
      const typeName = match[1];
      if (!applicationTypeNames.has(typeName)) continue;
      if (CAST_ALLOWLIST.has(`${relativePath}::${typeName}`)) continue;
      fail(
        `${relativePath}: \`as unknown as ${typeName}\` casts an application-declared type in infrastructure; introduce a thin adapter instead.`,
      );
    }
  }

  // #1576: Nest module imports must not cycle. For every
  // src/modules/<owner>/**/*.module.ts, collect imports of other
  // modules' *.module.ts files, build the owner graph, and fail on a
  // cycle naming the modules in it.
  /** @param {string} file */
  function moduleOwnerOf(file) {
    const relativePath = relative(root, file).replace(/\\/g, '/');
    const match = /^src\/modules\/([^/]+)\//.exec(relativePath);
    return match?.[1];
  }

  /** @type {Map<string, Set<string>>} */
  const moduleGraph = new Map();
  /** @param {string} owner */
  function moduleEdges(owner) {
    let edges = moduleGraph.get(owner);
    if (edges === undefined) {
      edges = new Set();
      moduleGraph.set(owner, edges);
    }
    return edges;
  }

  /**
   * Owner of a specifier resolved through public/ re-exports of
   * *.module files. A `.module` specifier counts itself; a
   * `public/`-facade import counts when that facade re-exports a
   * `*.module.ts` file; `import type` never counts.
   * @param {string} specifier @param {string} importerDir @param {boolean} typeOnly
   * @returns {string | undefined}
   */
  function moduleOwnerOfSpecifier(specifier, importerDir, typeOnly) {
    if (typeOnly) return undefined;
    let resolved;
    const aliased = /^@\/modules\/([^/]+)\//.exec(specifier);
    if (aliased !== null) {
      resolved = `src/modules/${aliased[1]}/${specifier.slice(
        `@/modules/${aliased[1]}/`.length,
      )}`;
    } else if (specifier.startsWith('.')) {
      resolved = relative(root, join(importerDir, specifier))
        .replace(/\\/g, '/')
        .replace(/\.module$/, '');
    } else if (/^@\/(?!modules\/)/.test(specifier)) {
      resolved = `src/${specifier.slice(2)}`;
    }
    if (resolved === undefined) return undefined;
    if (specifier.endsWith('.module') || resolved.endsWith('.module.ts')) {
      return /^src\/modules\/([^/]+)\//.exec(resolved)?.[1];
    }
    const facadePath = join(root, resolved.replace(/\.(?:ts|js)$/, '') + '.ts');
    const facadeReal = [facadePath, join(root, resolved + '.ts')].find(
      (candidate) => sourceFiles.includes(candidate),
    );
    if (facadeReal === undefined) return undefined;
    if (!resolved.replace(/\\/g, '/').includes('/public/')) return undefined;
    const facadeText = sourceText(facadeReal);
    const facadeSourceFile = ts.createSourceFile(
      facadeReal,
      facadeText,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const statement of facadeSourceFile.statements) {
      const reExported = moduleSpecifierOf(statement);
      if (reExported === undefined || !reExported.endsWith('.module')) continue;
      const reOwner = moduleOwnerOfSpecifier(
        reExported,
        dirname(facadeReal),
        false,
      );
      if (reOwner !== undefined) return reOwner;
    }
    return undefined;
  }

  for (const file of sourceFiles.filter(
    (candidate) =>
      !candidate.endsWith('.spec.ts') &&
      candidate.endsWith('.module.ts') &&
      moduleOwnerOf(candidate) !== undefined,
  )) {
    const owner = /** @type {string} */ (moduleOwnerOf(file));
    const sourceFile = ts.createSourceFile(
      file,
      sourceText(file),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const statement of sourceFile.statements) {
      const specifier = moduleSpecifierOf(statement);
      if (specifier === undefined) {
        continue;
      }
      const typeOnly =
        (ts.isImportDeclaration(statement) &&
          statement.importClause?.phaseModifier ===
            ts.SyntaxKind.TypeKeyword) ||
        (ts.isExportDeclaration(statement) &&
          statement.exportClause !== undefined &&
          ts.isNamedExports(statement.exportClause) &&
          statement.exportClause.elements.length > 0 &&
          statement.exportClause.elements.every(
            (element) => element.isTypeOnly,
          ));
      const imported = moduleOwnerOfSpecifier(
        specifier,
        dirname(file),
        typeOnly,
      );
      if (imported !== undefined && imported !== owner) {
        moduleEdges(owner).add(imported);
      }
    }
    moduleEdges(owner);
  }

  /** @type {Map<string, 'visiting' | 'done'>} */
  const moduleVisitState = new Map();
  /** @type {string[]} */
  const moduleStack = [];
  /** @type {Set<string>} */
  const reportedModuleCycles = new Set();

  /** @param {string} owner */
  function visitModule(owner) {
    moduleVisitState.set(owner, 'visiting');
    moduleStack.push(owner);
    for (const imported of moduleGraph.get(owner) ?? []) {
      const state = moduleVisitState.get(imported);
      if (state === 'visiting') {
        const cycleStart = moduleStack.indexOf(imported);
        const cycle = [...moduleStack.slice(cycleStart), imported];
        const key = cycle.join(' -> ');
        if (!reportedModuleCycles.has(key)) {
          reportedModuleCycles.add(key);
          fail(
            `Nest module import cycle: ${cycle.join(' -> ')}; break the cycle by moving the shared behaviour behind an application port at the owning boundary`,
          );
        }
      } else if (state === undefined) {
        visitModule(imported);
      }
    }
    moduleStack.pop();
    moduleVisitState.set(owner, 'done');
  }

  for (const owner of moduleGraph.keys()) {
    if (!moduleVisitState.has(owner)) {
      visitModule(owner);
    }
  }

  // #2034: `no-circular` sees cycles between files, not between module
  // directories. Build the runtime owner graph from every non-spec source file
  // and fail on any cycle, naming the edges that take part in it. Published
  // seams still count: a seam change can silently move an admission guard.
  /** @type {Map<string, Map<string, string[]>>} */
  const directoryGraph = new Map();
  /** @param {string} owner @param {string} imported @param {string} edge */
  function addDirectoryEdge(owner, imported, edge) {
    let targets = directoryGraph.get(owner);
    if (targets === undefined) {
      targets = new Map();
      directoryGraph.set(owner, targets);
    }
    const edges = targets.get(imported);
    if (edges === undefined) targets.set(imported, [edge]);
    else edges.push(edge);
  }

  for (const file of sourceFiles.filter(
    (candidate) => candidate.endsWith('.ts') && !candidate.endsWith('.spec.ts'),
  )) {
    const from = relative(root, file).replace(/\\/g, '/');
    const owner = /^src\/modules\/([^/]+)\//.exec(from)?.[1];
    // Only these two spellings can leave the file's own module.
    if (
      owner === undefined ||
      !mayName(sourceText(file), '@/modules/', '../')
    ) {
      continue;
    }
    const sourceFile = ts.createSourceFile(
      file,
      sourceText(file),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const statement of sourceFile.statements) {
      const specifier = moduleSpecifierOf(statement);
      if (specifier === undefined) continue;
      // Inline `type` specifiers are as erased as `import type` at runtime.
      const typeOnly =
        (ts.isImportDeclaration(statement) &&
          (statement.importClause?.phaseModifier ===
            ts.SyntaxKind.TypeKeyword ||
            (statement.importClause?.name === undefined &&
              statement.importClause?.namedBindings !== undefined &&
              ts.isNamedImports(statement.importClause.namedBindings) &&
              statement.importClause.namedBindings.elements.length > 0 &&
              statement.importClause.namedBindings.elements.every(
                (element) => element.isTypeOnly,
              )))) ||
        (ts.isExportDeclaration(statement) &&
          (statement.isTypeOnly ||
            (statement.exportClause !== undefined &&
              ts.isNamedExports(statement.exportClause) &&
              statement.exportClause.elements.length > 0 &&
              statement.exportClause.elements.every(
                (element) => element.isTypeOnly,
              ))));
      if (typeOnly) continue;
      let resolved;
      const alias = /^@\/modules\/([^/]+)\//.exec(specifier);
      if (alias !== null)
        resolved = `src/modules/${alias[1]}/${specifier.slice(`@/modules/${alias[1]}/`.length)}`;
      else if (specifier.startsWith('.'))
        resolved = relative(root, join(dirname(file), specifier)).replace(
          /\\/g,
          '/',
        );
      if (resolved === undefined) continue;
      const imported = /^src\/modules\/([^/]+)\//.exec(resolved)?.[1];
      if (imported === undefined || imported === owner) continue;
      addDirectoryEdge(owner, imported, `${from} -> ${resolved}`);
    }
  }

  /** @type {Map<string, 'visiting' | 'done'>} */
  const directoryVisitState = new Map();
  /** @type {string[]} */
  const directoryStack = [];
  /** @type {Set<string>} */
  const reportedDirectoryCycles = new Set();
  /** @param {string} owner */
  function visitDirectory(owner) {
    directoryVisitState.set(owner, 'visiting');
    directoryStack.push(owner);
    for (const imported of directoryGraph.get(owner)?.keys() ?? []) {
      const state = directoryVisitState.get(imported);
      if (state === 'visiting') {
        const cycle = [
          ...directoryStack.slice(directoryStack.indexOf(imported)),
          imported,
        ];
        const key = cycle.join(' -> ');
        if (!reportedDirectoryCycles.has(key)) {
          reportedDirectoryCycles.add(key);
          const files = cycle
            .slice(0, -1)
            .flatMap((from, index) =>
              (directoryGraph.get(from)?.get(cycle[index + 1]) ?? []).sort(),
            );
          fail(
            `Module directory import cycle: ${cycle.join(' -> ')}; files: ${files.join(', ')}`,
          );
        }
      } else if (state === undefined) {
        visitDirectory(imported);
      }
    }
    directoryStack.pop();
    directoryVisitState.set(owner, 'done');
  }

  for (const owner of directoryGraph.keys()) {
    if (!directoryVisitState.has(owner)) visitDirectory(owner);
  }

  return { failures, stoppedEarly: false };
}

/** Prints each failure as the CLI always did and reports whether any exist. */
/** @param {string[]} failures @returns {boolean} */
function report(failures) {
  for (const message of failures) {
    console.error(`Architecture check failed: ${message}`);
  }
  return failures.length > 0;
}

function main() {
  const root = process.cwd();
  const { failures, stoppedEarly } = collectSourceTextFailures({ root });
  const failed = report(failures);
  if (stoppedEarly) {
    process.exit(1);
  }

  const dependencyCruiserConfigPath = join(root, '.dependency-cruiser.cjs');
  const dependencyCruiserCachePath =
    cacheHelpers.dependencyCruiserCacheDirectory(root, [
      readFileSync(dependencyCruiserConfigPath, 'utf8'),
      readFileSync(join(root, 'tsconfig.json'), 'utf8'),
      readFileSync(join(root, 'package.json'), 'utf8'),
      readFileSync(join(root, 'bun.lock'), 'utf8'),
      // #1438: the generated Prisma client is what makes `@prisma-client/*`
      // resolvable, so "missing" and "present" must not share a cache entry.
      cacheHelpers.generatedPrismaClientFingerprint(root),
    ]);
  cacheHelpers.pruneDependencyCruiserCache(root, dependencyCruiserCachePath);
  const result = spawnSync(
    process.execPath,
    [
      // The tool comes from this repository, not from the scanned root, so the
      // spec can scan an isolated copy of the tree (#1636).
      fileURLToPath(
        new URL(
          '../../../node_modules/dependency-cruiser/bin/dependency-cruiser.mjs',
          import.meta.url,
        ),
      ),
      '--cache',
      dependencyCruiserCachePath,
      '--cache-strategy',
      'content',
      '--config',
      '.dependency-cruiser.cjs',
      '--output-type',
      'err-long',
      'src',
    ],
    { cwd: root, stdio: 'inherit' },
  );

  if (result.error !== undefined && result.error !== null) {
    console.error(
      `Could not start dependency-cruiser: ${result.error.message}`,
    );
    process.exit(1);
  }

  process.exit(Math.max(failed ? 1 : 0, result.status ?? 1));
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
