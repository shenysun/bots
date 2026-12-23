# Opt-In Exploratory E2E Directory

Files placed here are **excluded** from default Playwright discovery (`pnpm test:e2e`, `pnpm test:e2e:smoke`).

To run exploratory probes reusing the exact same preflight (`doctor`), fixtures, credential-scanning evidence guard, and process cleanup:

```sh
E2E_EXPLORE=1 pnpm --filter @bots/e2e exec playwright test --project=explore-web
E2E_EXPLORE=1 pnpm --filter @bots/e2e exec playwright test --project=explore-desktop
```

Naming conventions:
- `web-*.explore.ts` (or `*.explore.ts`): picked up by `explore-web`.
- `desktop-*.explore.ts`: picked up by `explore-desktop`.

Promote durable regressions from `tests/explore/` into `tests/specs/` once stabilized.
