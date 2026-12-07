---
paths:
  - "src/**/*.ts"
  - "test/**/*.ts"
  - "scripts/**/*.mjs"
  - "scripts/**/*.cjs"
  - "scripts/**/*.js"
---

# TypeScript rules

- Keep `strict` green for all JavaScript under `scripts/`, including specs (#1776). `tsconfig.scripts.json` checks `.mjs`, `.cjs`, and `.js` with `allowJs` and `checkJs`; use JSDoc types and narrow nullable values and caught errors. `bun run type-check:scripts` enforces this scope.
- In `tsconfig.json`, keep `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `allowUnreachableCode` (false), and `allowUnusedLabels` (false) green. The unused/import flags are a second defense layer beside Bun lint `no-unused-vars`, so nobody removes them as redundant.
- Keep `noPropertyAccessFromIndexSignature` green in `tsconfig.json` (#1775): a read through an index signature — a JSON document, a row shape, an env map — must be spelled `obj['key']`, so a misspelled key fails the type check instead of silently reading `undefined`.
- Keep `skipLibCheck` (false, in both `tsconfig.json` and `tsconfig.scripts.json`) green: dependency and generated declaration files are type-checked, so a drifted `.d.ts` fails the gate instead of surfacing as wrong runtime behavior. Import only a package's public surface — a deep path the package's `exports` map does not list is a resolution error, not something to route around.
- Do not use `any`, broad `as` casts, non-null assertions, or `@ts-ignore` to bypass a boundary.
- Use named exports and explicit return types on exported functions, ports, and public methods.
- Use the `node:` protocol for Node built-ins.
- Keep TypeBox schemas at transport boundaries and derive types from them; application/domain code should consume inferred types.
- Prefer small discriminated unions over stringly typed flags.
- Enforced by `bun lint`: `typescript/no-non-null-assertion` and `typescript/explicit-module-boundary-types` in `.oxlintrc.json` (#1346); `unicorn/prefer-node-protocol` for the `node:` rule above (#1832).
- Enforced by `tsc` (`bun run type-check`): `noUnusedLocals` and `noUnusedParameters` for unused code; `bun lint` catches the same finding through the `correctness` category, which is why `no-unused-vars` is not named in `.oxlintrc.json` `rules{}`.
