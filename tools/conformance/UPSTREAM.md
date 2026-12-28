# Source

Repository: https://github.com/joelhooks/rat-stack

Commit: `447836e4d314d622d459d059505e2116e822f452`

Copied on 2026-12-17. Owner: Tiger Team maintainers (backup owner: repository owner).

Reason: npm `ratstack@0.1.0` does not export `ratstack/conformance`, and `@rat-stack/*` packages are private. This folder keeps only the files required for `verifyAuthorityVectors`, `verifyAuthorityProfile`, `verifyVerdictVectors`, and `assessEvidenceCompleteness`, their transitive local imports, and the two published vector suites. Remove this folder and switch back to the published package when an audited upstream release exports the conformance subpath. Track upstream security advisories and commits on `joelhooks/rat-stack` before refreshing files. To refresh, copy the listed files from a pinned commit, reapply the extension change below if needed, update the SHA-256 digests, and run `bash verify/run.sh conformance`.

Keep this folder out of Worker and shared runtime imports (`apps/*/src` and `packages/*/src`).

## Files

| Local path | Upstream path | Upstream SHA-256 | Local SHA-256 |
| --- | --- | --- | --- |
| `src/conformance.ts` | `packages/capability/src/conformance.ts` | `48809278111ac8a7bd11ec22d0e94435b9c48eba17d19641bb49ad6ceb0e66b8` | `da8097c5d1b4085ca11adf7c2446939be084627f5cbdf421d1fc70facf303a7e` |
| `src/verdict.ts` | `packages/capability/src/verdict.ts` | `fa6c364ec62a75d2839cb361dd285c2819638fc900b85a936a6c56f26bed942c` | `e1f664ad39ce6f7a3ec7266e5a5fe694c5d5f0f96eeba0123b42e2edd256b385` |
| `src/authority-matrix.ts` | `packages/capability/src/authority-matrix.ts` | `6cb938fecafe39e6ae28b7e654f431d210783ddcae83000b93ad99523769e72f` | unchanged |
| `vectors/authority-boundary.v1.json` | `packages/capability/vectors/authority-boundary.v1.json` | `5e77c873943e22f514c527c8107503037947a2c43b23d5560c55858d79525813` | unchanged |
| `vectors/verdict-lattice.v1.json` | `packages/capability/vectors/verdict-lattice.v1.json` | `ee080719bada9e3aea913b357ed08acac78ea86fca7f25c37fb2283a6091d694` | unchanged |

## Local changes

- `src/conformance.ts`: replaced four relative `.js` module specifiers with `.ts` (`./authority-matrix.ts` and `./verdict.ts` on lines 4, 15, 16, and 18) so Node runs the TypeScript modules directly with `rewriteRelativeImportExtensions` enabled. No logic changed.
- `src/verdict.ts`: changed the private `verified` `WeakSet` to a typed `WeakMap` and parameterized `evaluateGate` with `<Reading>` (`reading: Reading`) instead of `reading: unknown`, removing the `oxlint-disable-next-line anti-slop/no-unknown-parameters` suppression comment without triggering `anti-slop/no-known-value-widening`. Runtime identity-checking behavior is unchanged.
- All other vendored files are unchanged.

## License

```text
MIT License

Copyright (c) 2026 Joel Hooks

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
