# Scaffold a module

Use when a user asks for a new AIHUB module with an externally observable behavior.

1. Read the relevant implementation spec and `CONTEXT.md`.
2. Confirm the module belongs in the current MVP and has a first behavior to test.
3. Write the domain or application test first and verify RED.
4. Create only the layers that contain behavior under `src/modules/`.
   Follow ADR-0232: one feature may use `<module>/<layer>/`; two or more features use `<module>/<feature>/<layer>/`. A feature is a coherent capability with consistent rules or a lifecycle, not an endpoint, version, transport, adapter, or maintenance mechanism. Convert before merging a second feature. Keep feature-owned code and specs together, genuinely module-wide code under `shared/<layer>/`, and module-wide `public/`, `testing/`, and composition files at module level. Preserve feature-local composition roots and existing dependency restrictions. Create no empty layers or `.gitkeep` placeholders; keep each layer and direct concern subfolder within 20 entries. Review all twelve module classifications in ADR-0232 when extending one; no new generator or layout checker is needed.
5. Add application ports before concrete infrastructure and keep module wiring in the module file.
6. Register the module in `src/app.module.ts`, run focused tests, type-check, and architecture checks.
7. Do not create empty Speaking/Reading, billing, or async modules.
