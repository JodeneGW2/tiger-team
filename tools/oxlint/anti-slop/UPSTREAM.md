# Source

Repository: https://github.com/dmmulroy/anti-slop

Commit: `c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b`

Copied the complete `src/` directory on 2026-09-13. Source files are unchanged.
The upstream MIT license is in `LICENSE`. Nested source licenses are retained.

## Rules from Rat Stack

Copied on 2026-12-26 from `tools/oxlint/anti-slop/` in
https://github.com/joelhooks/rat-stack at commit
`0da8188316e19980e5263cfdc0bd0f3d2b53fecc` (MIT). Rat Stack takes these rules
from https://github.com/K-Mistele/anti-slop at commit
`b7c1619b4d51b4815e89ba3700a975a6ec54b8c3` (MIT).

- `rules/max-ternary-depth.ts` and its test.
- `effect/rules/no-manual-tagged-type.ts`, `prefer-tagged-error-handling.ts`,
  `require-cause-when-narrowing.ts`, `require-operation-span.ts` and their tests.
- `effect/shared/effect-modules.ts`.

The rules read the syntax tree only. They use no file, network or process API.
Local changes: the two `index.ts` files register the rules, and the
`max-ternary-depth` message names `Match` and not `switch`.

## Activation

`oxlint.config.ts` sets all generic rules to `error`.
It also sets these Effect rules to `error`: `no-manual-effect-error-tag`,
`no-manual-tag-comparison`, `no-manual-tagged-construction`,
`no-manual-tagged-type`, `no-service-constructor-imports`,
`prefer-effect-match`, `prefer-tagged-error-handling`,
`require-cause-when-narrowing` and `require-operation-span`.

No rule is deferred. Do not add a finding to a baseline.
