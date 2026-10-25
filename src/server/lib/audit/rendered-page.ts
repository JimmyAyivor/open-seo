import { z } from "zod";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import type { RenderUsage } from "@/shared/audit-rendering";
import { MAX_HTML_BYTES, readTextUpTo } from "./html-response";
import { isCrawlableUrl, normalizeAndValidateStartUrl } from "./url-policy";
import {
  BrowserAcquisitionBlockedError,
  BrowserAcquisitionDeferredError,
  type BrowserAcquisitionResult,
} from "./browser-acquisition";

import { renderWithCloudflare } from "./rendered-page-cloudflare";
import {
  usableHtml,
  logRenderFailure,
  type RenderedPage,
  type RenderFailureCategory,
} from "./rendered-page-result";
export type { RenderedPage } from "./rendered-page-result";

type RenderOptions = {
  // Either renderer may be missing: Docker has no browser binding, and the
  // Context key is optional on self-hosted Cloudflare deployments.
  browser?: BrowserWorker;
  acquireBrowser?: (deadline: number) => Promise<BrowserAcquisitionResult>;
  contextApiKey?: string;
  /** Logged with each attempt; reads outside an audit have none. */
  auditId?: string;
  // Counts every provider attempt, including rejected ones: both providers
  // bill a request whether or not the HTML turned out to be usable.
  usage: RenderUsage;
};

// Context includes key_metadata on every authenticated response, error or not.
const usageSchema = z.object({
  key_metadata: z
    .object({ credits_consumed: z.number().nonnegative().optional() })
    .optional(),
});
const contextSchema = z.object({
  success: z.literal(true),
  type: z.literal("html"),
  html: z.string(),
  metadata: z.object({ finalUrl: z.string().url() }),
  finalDOMState: z.literal("loaded"),
});

// JSON escaping can expand an HTML byte up to sixfold. Bound the transport
// before JSON.parse as well as the decoded HTML before it reaches the parser.
// A body cut off at the bound is incomplete JSON, so parsing rejects it.
const MAX_RESPONSE_BYTES = 8 * MAX_HTML_BYTES;

async function renderWithContext(
  url: string,
  contextApiKey: string,
  auditId: string | undefined,
): Promise<{
  html: string | null;
  credits: number;
  httpStatus: number | null;
}> {
  const endpoint = new URL("https://api.context.dev/v1/web/scrape/html");
  endpoint.search = new URLSearchParams({
    url,
    maxAgeMs: "0",
    useMainContentOnly: "false",
    waitForMs: "1000",
    "pdf[shouldParse]": "false",
    "timeoutOpts[milliseconds]": "30000",
    "timeoutOpts[behavior]": "fail",
  }).toString();

  let html: string | null = null;
  let creditsUsed: number | null = null;
  let httpStatus: number | null = null;
  let failureCategory: RenderFailureCategory = "provider_exception";
  try {
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${contextApiKey}` },
      signal: AbortSignal.timeout(35_000),
    });
    httpStatus = response.status;
    // HTTP errors take precedence even when reading or parsing the body fails.
    if (!response.ok) failureCategory = "provider_http_error";
    const body = await readTextUpTo(response, MAX_RESPONSE_BYTES);
    if (response.ok) failureCategory = "invalid_response";
    const json: unknown = JSON.parse(body);
    // Usage first: a rejected or partial document still cost a credit.
    const usage = usageSchema.safeParse(json);
    creditsUsed = usage.success
      ? (usage.data.key_metadata?.credits_consumed ?? null)
      : null;
    if (!response.ok) throw new Error(`Rendering provider HTTP ${httpStatus}`);
    const data = contextSchema.parse(json);
    failureCategory = "unusable_html";
    html = usableHtml(url, data.metadata.finalUrl, data.html);
  } catch {
    // Provider bodies/errors can contain page data or credentials. Nothing
    // raw is logged, and a paid call is never retried automatically.
    logRenderFailure(auditId, "context", failureCategory, httpStatus);
  }
  // Context charges one credit per scrape. Bill what it reports; only assume
  // one credit for a usable page that omits its usage, never for a failure.
  return { html, credits: creditsUsed ?? (html ? 1 : 0), httpStatus };
}

/**
 * Cloudflare Browser Run first, because it costs a fraction of Context. Context
 * renders only the pages Cloudflare could not: a failure, a bot challenge, or
 * an origin error.
 */
async function renderPage(
  url: string,
  options: RenderOptions,
): Promise<RenderedPage> {
  if (!isCrawlableUrl(url) || new URL(url).username || new URL(url).password) {
    throw new Error("Invalid rendering target");
  }

  try {
    await normalizeAndValidateStartUrl(url, { requirePublicDns: true });
  } catch {
    throw new Error("Invalid rendering target");
  }

  if (options.browser) {
    options.usage.cloudflareAttempts += 1;
    let page: RenderedPage | null;
    try {
      page = await renderWithCloudflare(
        url,
        options.browser,
        options.auditId,
        options.acquireBrowser,
      );
    } catch (error) {
      if (
        error instanceof BrowserAcquisitionDeferredError ||
        error instanceof BrowserAcquisitionBlockedError
      )
        options.usage.cloudflareAttempts -= 1; // Coordinator confirmed no dispatch.
      throw error;
    }
    console.info("site_audit:render", {
      auditId: options.auditId,
      provider: "cloudflare",
      outcome: page ? "ok" : "fallback",
    });
    if (page) return page;
  }

  if (options.contextApiKey) {
    const { html, credits, httpStatus } = await renderWithContext(
      url,
      options.contextApiKey,
      options.auditId,
    );
    options.usage.contextCredits += credits;
    console.info("site_audit:render", {
      auditId: options.auditId,
      provider: "context",
      httpStatus,
      creditsUsed: credits,
      outcome: html ? "ok" : "error",
    });
    // Context reports no origin status.
    if (html) return { html, status: null };
  }
  throw new Error("Unable to render this page");
}

export const RenderedPageService = { renderPage } as const;
