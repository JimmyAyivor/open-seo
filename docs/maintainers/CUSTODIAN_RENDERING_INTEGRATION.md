# Custodian rendering integration notes

Status: integration branch created; source port is staged pending dependency and runtime verification.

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

The custom branch's renderer uses the `@cloudflare/puppeteer` `BrowserWorker` contract and Puppeteer/CDP for request interception, navigation, isolated-world DOM extraction, and cleanup. The current upstream `package.json` and `pnpm-lock.yaml` contain no `@cloudflare/puppeteer` entry; the preserved custom branch pins `@cloudflare/puppeteer` `1.4.0`. Its `browser-acquisition-coordinator.ts` reserves browser acquisition through Durable Object storage and dispatches the provider request only after reservation. Upstream v0.1.38 instead types the existing binding around `BrowserRun.quickAction("content", ...)`; the audit workflow now lives in `src/server/workflows/siteAuditWorkflowCrawl.ts` and passes `env.BROWSER` plus the Context provider transport into `RenderedPageService`. The old workflow/helper boundaries from the custom branch no longer match.

The audit worker already owns the `AuditScratchpad` Durable Object and the `BROWSER` binding. The scratchpad currently owns crawl frontier/throttle state and exposes its storage only inside the class; it is the appropriate place to add a narrow atomic acquisition-admission RPC so reservation and provider dispatch stay under one durable owner. The crawl workflow already has the scratchpad instance when it constructs the renderer. The port should adapt the custom renderer to the current audit scratchpad/workflow lifecycle, add and lock the Puppeteer dependency, and keep the current `BrowserRun.quickAction` path available. It must not add another binding, change the default renderer, or bypass the new usage/credit accounting.

## Port plan

1. Keep the upstream `BrowserRun.quickAction` path as the default and preserve its Context fallback, usage accounting, URL validation, and response-size bounds.
2. Reuse the existing `env.BROWSER` binding and adapt the custom renderer behind an explicit optional rendering strategy. Keep `quickAction` as the default until the Puppeteer path passes tests.
3. Add a narrowly scoped admission RPC to `AuditScratchpad`, using its own storage transaction for the reservation and its existing `BROWSER` binding for provider dispatch. Keep the durable pending marker on ambiguous acquisition outcomes; never retry a paid/possibly-created browser session automatically.
4. Preserve the custom renderer's security controls: public-DNS validation, same-target top-level navigation, request interception, bounded DOM extraction, bounded provider response parsing, no raw provider/page payloads in logs, and bounded cleanup.
5. Add tests for admission contention, deferred/blocked/failed acquisition, timeout at each stage, redirect/navigation rejection, oversized DOM/provider responses, cleanup, usage accounting, and fallback behavior.
6. Add `@cloudflare/puppeteer` `1.4.0` and a lockfile entry using the package metadata from the preserved custom branch, then verify dependency integrity.
7. Run focused renderer tests, type-check, lint, full build, and the relevant audit workflow tests before considering a PR.

## Explicitly not done

- No rendering source files or package manifests have been changed on this branch yet. The binding decision is resolved: reuse the existing Browser Run `BROWSER` binding; do not add a second one.
- Verified: upstream has no Puppeteer dependency in either `package.json` or `pnpm-lock.yaml`; the preserved custom branch pins `@cloudflare/puppeteer` `1.4.0`.
- Verified: `src/audit-worker.ts` exports the `AuditScratchpad` DO, and `deploy/alchemy/alchemy.run.ts` provisions both `BROWSER: Cloudflare.Browser()` and `AUDIT_SCRATCHPAD` on that worker. `src/server/features/audit/AuditScratchpad.ts` is the current durable owner; it already uses storage transactions for other workflow state but has no browser-admission RPC yet.
- No migrations, worker bindings, secrets, deployment configuration, or production resources have been changed.
- No build or test suite has been run; source edits are not yet validated.
- No deployment, merge, or pull request has been created.

This note records the verified integration boundary so the next implementation step does not accidentally discard the upstream rendering contract or the Custodian concurrency safeguards.
