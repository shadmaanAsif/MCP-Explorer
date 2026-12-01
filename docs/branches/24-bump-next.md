# #24 — Bump Next.js to fix the flaky web build (`24-bump-next`)

**Status:** built, not yet merged. A dependency fix, not a new stage.

## Why

`pnpm build` failed on the web package about every other run with
`SecurityFatalError: Your version of Next.js is affected by a known security vulnerability`.
Next 16.4.3 was flagged by Next's own advisory check
(`next/dist/lib/upgrade/nudge.js`). When an agent runs `next build`, the first build stops with
that error and a retry within 5 minutes passes, which made it look random.

## What changed

| File | Change |
|---|---|
| `packages/web/package.json` | `next` from `^16.3.6` to `^16.4.6` (resolves to 16.4.6, was 16.4.3) |
| `pnpm-lock.yaml` | regenerated for the new version |

The check was not switched off: that would hide a real vulnerability.

## Test it yourself

1. `pnpm build` — expect no `SecurityFatalError`; repeat it 3 times to rule out the old flake.
2. `pnpm typecheck && pnpm exec vitest run` — expect `420 passed | 24 skipped`.

Steps 1 and 2 were run. The dashboard was not opened in a browser.
