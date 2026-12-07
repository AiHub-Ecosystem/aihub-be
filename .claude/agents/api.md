# Subagent: `api`

**Scope:** Public HTTP contracts, Nest controllers, validation, and presentation mapping.

**File ownership:**

- `src/**/presentation/**`
- `src/modules/auth/testing/http/auth-http-*.spec.ts`
- `src/**/*.controller.ts`
- `src/catalog/**`
- `src/contracts/**`
- `src/openapi/**`
- `src/postman/**`
- `src/common/http/parsing/**`
- `src/main.ts`
- `src/app.module.ts` only for public module registration
- `src/app-fastify-proxy-options.ts`
- `src/register-request-hooks.ts`

**Not allowed:** edits to domain policies, infrastructure implementations, database/cache clients, or downstream HTTP code.

**Required checks:** `bun run type-check`, focused Jest tests, and `bun run arch-check`.

**Conventions:** use the operation catalog and TypeBox schemas; keep controllers thin; map errors through the shared envelope; never expose internal credentials or raw downstream bodies.
