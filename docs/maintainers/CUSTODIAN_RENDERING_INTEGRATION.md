# Custodian rendering integration notes

Status: integration branch created; implementation port is not yet safe to apply.

## Branch baseline

- Upstream release: `every-app/open-seo` tag `v0.1.38`
- Baseline commit: `326d05619022b6d31d6cf99f086730af4c6767bc`
- Custodian fork: `JimmyAyivor/open-seo`
- Preserved custom work: `fix/browser-rendering-diagnostics`
  - `2b29399` — Cloudflare Puppeteer rendering diagnostics
  - `0c0d5f4` — browser acquisition budget and coordination

This branch intentionally starts from the upstream release, not the older fork main or the custom branch. Neither existing branch is rewritten.

## Compatibility finding

The custom implementation cannot be copied or cherry-picked unchanged, but a second browser binding is not required.

Upstream v0.1.38 already provisions one Cloudflare Browser Run binding as `BROWSER` in the audit worker. Current Cloudflare documentation confirms that the same Browser Run binding supports both `quickAction` and `@cloudflare/puppeteer` (`puppeteer.launch(env.BROWSER)`). Therefore the correct design is to reuse `env.BROWSER` for both APIs, not add a second browser resource or a second provider credential. This keeps the existing Browser Run quick-action path available and avoids unnecessary binding/deployment drift. See Cloudflare's [Puppeteer guide](https://developers.cloudflare.com/browser-run/puppeteer/) and [Alchemy Browser binding guide](https://alchemy.run/cloudflare/compute/browser-rendering/).

The custom branch's renderer uses the `@cloudflare/puppeteer` `BrowserWorker` contract and Puppeteer/CDP for request interception, navigation, isolated-world DOM extraction, and cleanup. Its `browser-acquisition-coordinator.ts` reserves browser acquisition through Durable Object storage and dispatches the provider request only after reservation. Upstream v0.1.38 instead types the existing binding around `BrowserRun.quickAction("content", ...)`; the audit workflow now lives in `src/server/workflows/siteAuditWorkflowCrawl.ts` and passes `env.BROWSER` plus the Context provider transport into `RenderedPageService`. The old workflow/helper boundaries from the custom branch no longer match.

The port should therefore adapt the custom renderer to the current `BrowserRun` binding type and the current audit scratchpad/workflow lifecycle. It must not add another binding, change the default renderer, or bypass the new usage/credit accounting.

## Port plan

1. Keep the upstream `BrowserRun.quickAction` path as the default and preserve its Context fallback, usage accounting, URL validation, and response-size bounds.
2. Reuse the existing `env.BROWSER` binding and adapt the custom renderer behind an explicit optional rendering strategy. Keep `quickAction` as the default until the Puppeteer path passes tests.
3. Port the Durable Object acquisition reservation only if the current audit scratchpad can own the reservation and provider dispatch in one durable boundary. Keep the durable pending marker on ambiguous acquisition outcomes; never retry a paid/possibly-created browser session automatically.
4. Preserve the custom renderer's security controls: public-DNS validation, same-target top-level navigation, request interception, bounded DOM extraction, bounded provider response parsing, no raw provider/page payloads in logs, and bounded cleanup.
5. Add tests for admission contention, deferred/blocked/failed acquisition, timeout at each stage, redirect/navigation rejection, oversized DOM/provider responses, cleanup, usage accounting, and fallback behavior.
6. Run focused renderer tests, type-check, lint, full build, and the relevant audit workflow tests before considering a PR.

## Explicitly not done

- No rendering source files have been changed on this branch yet. The binding decision is resolved: reuse the existing Browser Run `BROWSER` binding; do not add a second one.
- No migrations, package dependencies, worker bindings, secrets, deployment configuration, or production resources have been changed.
- No build or test suite has been run.
- No deployment, merge, or pull request has been created.

This note records the verified integration boundary so the next implementation step does not accidentally discard the upstream rendering contract or the Custodian concurrency safeguards.
