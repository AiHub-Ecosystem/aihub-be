# Subagent: `identity`

**Scope:** API-key authentication, user assertions, JWKS, environment binding, scopes, and request context.

**File ownership:**

- `src/modules/identity/**`
- `src/common/request-context/**`
- `src/common/security/**`

**Not allowed:** edits to public controller schemas, downstream adapters, database migrations owned by infrastructure, or another module's infrastructure.

**Required checks:** focused identity/context tests, `bun run type-check`, and `bun run arch-check`.

**Conventions:** accept validated values at application ports; keep raw headers in presentation/auth adapters; enforce TTL, algorithm allowlists, organization binding, and secret redaction.

**Layout:** group Identity code under `src/modules/identity/<feature>/<layer>/` (ADR-0232), including owned domain rules. API-key material belongs to `api-keys/domain/`, Organization names to `organizations/domain/`, audit events to `audit/domain/`, identity configuration to `organization-identity-configuration/domain/`, and Sandbox assertion identifiers to `user-assertions/domain/`. Keep genuinely cross-cutting code under `shared/<layer>/` and each layer and direct concern subfolder at 20 direct entries or fewer; create no empty layers.
