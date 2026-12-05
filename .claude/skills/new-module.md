# Skill: New AIHUB module

Use when a module has a real first behavior.

1. Read the relevant spec and write the first behavior test.
2. Add only meaningful `domain`, `application`, `infrastructure`, and `presentation` directories.
   Follow ADR-0232 for every business module: one feature may keep `<module>/<layer>/`; two or more features use `<module>/<feature>/<layer>/`. Define features by capability rules or lifecycle, not endpoints, versions, transports, adapters, or maintenance mechanisms. Convert before merging a second feature; feature-first layout may remain if the module later shrinks. Keep owned code and specs with the feature; put genuinely module-wide code in `shared/<layer>/`, and retain module-wide `public/`, `testing/`, and composition files at module level. Preserve feature-local composition roots, public seams, and existing dependency boundaries. Create no empty layers or `.gitkeep` placeholders. Keep each layer and direct concern subfolder within 20 entries, independently of feature count; semantic classification remains a review responsibility.
3. Keep ports in application and concrete adapters in infrastructure.
4. Register providers in the module composition root.
5. Test the behavior and run architecture checks.

Do not scaffold empty Speaking, Reading, billing, or async modules.
