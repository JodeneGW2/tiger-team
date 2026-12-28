# Vendored padding-line-between-statements

Source: [ESLint Stylistic](https://github.com/eslint-stylistic/eslint-stylistic), commit `435c3ea0fd26a5fef9042c4b36b6e165fbbf8d08`.

Copied files:

- `packages/eslint-plugin/rules/padding-line-between-statements/padding-line-between-statements.ts`
- `packages/eslint-plugin/rules/padding-line-between-statements/types.d.ts` → `padding-line-options.d.ts`
- Root `LICENSE`, retained verbatim. Both OpenJS Foundation and ESLint Stylistic notices apply.

The rule is MIT-licensed. Keep `LICENSE` with every redistributed copy. No Stylistic, ESLint, TypeScript-ESLint or extra
parser runtime dependency is required.

## Local adaptations

- Upstream type aliases and `AST_NODE_TYPES` members are replaced with Oxlint's own types and string literals.
- `createRule` is replaced with `createPaddingLineRule(options)`. The anti-slop wrapper supplies the options and exposes none
  to users.
- The small AST helper surface lives in `padding-line-ast.ts`, built on Oxlint's public source-code and token API.
- Upstream naming and non-null assumptions stay localized here to keep future diffs reviewable. This file is not a model for
  new application code.

The opinionated policy lives in `../../rules/require-readable-spacing.ts`. It adds spacing without collapsing blank lines.

## Updating

Fetch an explicit upstream revision, compare the rule and types against this revision, port relevant fixes, and keep the
adapters above. Update this record and keep the license. The focused tests are
`../../rules/require-readable-spacing.test.ts` and `../../rules/require-readable-spacing-cli.test.ts`. They are not full upstream
conformance.
