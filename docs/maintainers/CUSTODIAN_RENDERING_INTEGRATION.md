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

The custom implementation cannot be copied or cherry-picked unchanged.

The custom branch's renderer uses the `@cloudflare/puppeteer` `BrowserWorker` contract and calls `binding.fetch` to acquire a browser session. It then uses Puppeteer/CDP for request interception, navigation, isolated-world DOM extraction, and cleanup. Its `browser-acquisition-coordinator.ts` reserves browser acquisition through Durable Object storage and dispatches the provider request only after reservation.

Upstream v0.1.38 uses a different contract in `src/server/lib/audit/rendered-page.ts`: `BrowserRun.quickAction("content", ...)`, typed as `Pick<BrowserRun, "quickAction">`. The audit workflow is now under `src/server/workflows/siteAuditWorkflowCrawl.ts` and passes `env.BROWSER` plus the Context provider transport into `RenderedPageService`. The old workflow/helper boundaries from the custom branch no longer match.

Consequently, importing the custom Puppeteer modules into this release would introduce a second browser-binding contract and would not make the current `BROWSER.quickAction` call use the coordinator. It could also silently leave the new worker configuration and generated environment types inconsistent.

## Port plan

1. Keep the upstream `BrowserRun.quickAction` path as the default and preserve its Context fallback, usage accounting, URL validation, and response-size bounds.
2. Decide explicitly whether Custodian wants a second Puppeteer-capable binding for the audit worker. If yes, add it to the audit worker configuration, deployment definitions, generated Worker types, local development setup, and self-hosting documentation as one coordinated change.
3. Adapt the custom renderer behind a separate provider interface. Do not replace the existing Browser Run provider until the Puppeteer provider is configured and its behavior is tested.
4. Port the Durable Object acquisition reservation only if the new provider dispatches through the same reservation owner. Keep the durable pending marker on ambiguous acquisition outcomes; never retry a paid/possibly-created browser session automatically.
5. Preserve the custom renderer's security controls: public-DNS validation, same-target top-level navigation, request interception, bounded DOM extraction, bounded provider response parsing, no raw provider/page payloads in logs, and bounded cleanup.
6. Add tests for admission contention, deferred/blocked/failed acquisition, timeout at each stage, redirect/navigation rejection, oversized DOM/provider responses, cleanup, usage accounting, and fallback behavior.
7. Run focused renderer tests, type-check, lint, full build, and the relevant audit workflow tests before considering a PR.

## Explicitly not done

- No rendering source files have been changed on this branch yet.
- No migrations, package dependencies, worker bindings, secrets, deployment configuration, or production resources have been changed.
- No build or test suite has been run.
- No deployment, merge, or pull request has been created.

This note records the verified integration boundary so the next implementation step does not accidentally discard the upstream rendering contract or the Custodian concurrency safeguards.
