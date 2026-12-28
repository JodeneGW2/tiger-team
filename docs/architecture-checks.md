# Architecture checks

Run `nix develop -c bash verify/run.sh architecture` when you change a module boundary.
Use `nix develop -c node tools/architecture/check.ts --json` for a machine-readable report.

Fix each violation at its source. Keep shared types and pure functions in a module
that both callers can import without loading the Worker or opening a cycle.

Do not add lint or TypeScript suppressions. CI rejects new suppressions and changes that extend their scope.

## Weekly read-only observer audit

Run a weekly read-only audit across verify families and recent daily maintenance reports.
Do not edit code during the audit; record concrete follow-up work instead.

- **Two ways of doing one thing:** flag duplicate helpers, parsers, or transport wrappers that solve the same problem across workspaces.
- **Stack-reuse opportunities:** flag custom local code that duplicates an existing shared package, Effect helper, or verify primitive.
- **Structural-law drift:** compare active suppressions, `tools/oxlint/tiger/baseline.json`, and recent fix hotspots against `tools/architecture/rules.ts`.
- **Boundary gaps:** check for new cross-layer imports, Worker leaks, or untested module edges that the fence does not yet enforce.
