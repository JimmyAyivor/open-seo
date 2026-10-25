import { z } from "zod";
import type { Browser, BrowserWorker } from "@cloudflare/puppeteer";
import {
  CLOUDFLARE_RENDER_TIMEOUT_MS,
  type RenderUsage,
} from "@/shared/audit-rendering";
import { classifyFetch } from "./classify-fetch";
import { MAX_HTML_BYTES, readTextUpTo, truncateToBytes } from "./html-response";
import { isCrawlableUrl, normalizeAndValidateStartUrl } from "./url-policy";
import { normalizeUrl } from "./url-utils";

type RenderOptions = {
  // Either renderer may be missing: Docker has no browser binding, and the
  // Context key is optional on self-hosted Cloudflare deployments.
  browser?: BrowserWorker;
  contextApiKey?: string;
  /** Logged with each attempt; reads outside an audit have none. */
  auditId?: string;
  // Counts every provider attempt, including rejected ones: both providers
  // bill a request whether or not the HTML turned out to be usable.
  usage: RenderUsage;
};

const sessionSchema = z.object({ sessionId: z.string().min(1) });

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

/**
 * The rendered HTML to analyze: the same first 1 MiB the direct crawl keeps,
 * which still holds the metadata and navigation the audit reads.
 */
function usableHtml(url: string, finalUrl: string, html: string) {
  // The existing direct fetch records redirects one hop at a time. A browser
  // must not silently substitute another URL's content into this page row.
  if (normalizeUrl(finalUrl, url) !== normalizeUrl(url, url)) {
    throw new Error("Rendering returned a different URL");
  }
  if (!html.trim()) throw new Error("Rendered HTML is empty");
  return truncateToBytes(html, MAX_HTML_BYTES);
}

/** The rendered HTML, with the origin's status when the renderer reports it. */
export type RenderedPage = { html: string; status: number | null };

type RenderFailureCategory =
  | "provider_http_error"
  | "provider_exception"
  | "invalid_response"
  | "unusable_html"
  | "origin_http_error";

function logRenderFailure(
  auditId: string | undefined,
  provider: "cloudflare" | "context",
  failureCategory: RenderFailureCategory,
  httpStatus: number | null,
) {
  // Only allowlisted fields: provider errors and validation details can contain
  // page data, target URLs, or credentials. Never pass them to the logger.
  console.info("site_audit:render_failure", {
    auditId,
    provider,
    failureCategory,
    ...(httpStatus === null ? {} : { httpStatus }),
  });
}

// A denied navigation must not be retried by a provider without interception.
class RenderingNavigationError extends Error {
  constructor() {
    super("Rendering navigation was blocked");
  }
}

async function closeBrowser(browser: Browser) {
  // The SDK's browser.close() logs raw protocol errors. Bound the CDP close
  // internally so even a stalled command always releases our connection.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        const session = await browser.target().createCDPSession();
        await session.send("Browser.close");
      })(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1_000);
      }),
    ]);
  } catch {
    // A timed-out/disconnected browser may already be closed.
  } finally {
    clearTimeout(timer);
    await browser.disconnect().catch(() => {});
  }
}

/** Browser protocol supplies the final URL; Quick Action metadata does not. */
async function renderWithCloudflare(
  url: string,
  binding: BrowserWorker,
  auditId: string | undefined,
): Promise<RenderedPage | null> {
  let failureCategory: RenderFailureCategory | null = "provider_exception";
  let httpStatus: number | null = null;
  let browser: Browser | undefined;
  const transport: { socket: Pick<WebSocket, "close"> | null } = {
    socket: null,
  };
  let expired = false;
  let blockedNavigation = false;
  const deadline = Date.now() + CLOUDFLARE_RENDER_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error("Rendering timed out"));
    }, CLOUDFLARE_RENDER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      timeout,
      (async () => {
        // Fail closed on DNS errors as well as private addresses. Browser Run
        // resolves independently: this is a preflight, not DNS pinning.
        if (expired) throw new Error("Rendering timed out");
        const { default: puppeteer } = await import("@cloudflare/puppeteer");
        browser = await puppeteer.launch(
          {
            fetch: async (input, init) => {
              if (expired) throw new Error("Rendering timed out");
              const response = await binding.fetch(input, {
                ...init,
                signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
              });
              // Retain the transport before SDK initialization. A launch that
              // stalls after upgrading must not leave an open CDP connection.
              if (response.webSocket) {
                transport.socket = response.webSocket;
                if (expired) {
                  response.webSocket.accept();
                  response.webSocket.close();
                  throw new Error("Rendering timed out");
                }
              }
              if (!response.ok && response.status !== 101) {
                httpStatus = response.status;
                failureCategory = "provider_http_error";
                await response.body?.cancel();
                throw new Error("Browser provider HTTP error");
              }
              if (init?.method === "POST") {
                // AcquireResponse is the installed SDK contract. Bound and
                // validate it before its own JSON parser sees provider data.
                httpStatus = response.status;
                const body = await readTextUpTo(response, 16_384);
                failureCategory = "invalid_response";
                const session = sessionSchema.parse(JSON.parse(body));
                failureCategory = "provider_exception";
                return Response.json(session);
              }
              return response;
            },
          },
          {
            keep_alive: 10_000,
            recording: false,
            guardrails: {
              allowedDomains: [new URL(url).hostname],
              allowedDomainSets: ["common-cdns"],
            },
          },
        );
        if (expired) {
          await closeBrowser(browser);
          throw new Error("Rendering timed out");
        }
        const page = await browser.newPage();
        await page.setCacheEnabled(false);
        await page.setBypassServiceWorker(true);
        await page.setRequestInterception(true);
        page.on("request", async (request) => {
          try {
            const target = request.url();
            const navigation = request.isNavigationRequest();
            const topLevel = navigation && request.frame() === page.mainFrame();
            if (
              expired ||
              !isCrawlableUrl(target) ||
              new URL(target).username ||
              new URL(target).password ||
              (topLevel && normalizeUrl(target) !== normalizeUrl(url))
            ) {
              if (navigation) blockedNavigation = true;
              await request.abort();
              return;
            }
            await normalizeAndValidateStartUrl(target, {
              requirePublicDns: true,
            });
            if (expired) await request.abort();
            else await request.continue();
          } catch {
            if (request.isNavigationRequest()) blockedNavigation = true;
            await request.abort().catch(() => {});
          }
        });
        const response = await page.goto(url, {
          waitUntil: "networkidle2",
          timeout: Math.max(1, deadline - Date.now()),
        });
        if (blockedNavigation) throw new RenderingNavigationError();
        failureCategory = "invalid_response";
        if (!response) return null;
        const status = response.status();
        if (!Number.isInteger(status)) return null;
        httpStatus = status;
        failureCategory = status >= 400 ? "origin_http_error" : "unusable_html";
        if (status >= 400) return null;
        // Read from the isolated world and bound the result before CDP sends
        // it to the Worker. The page cannot replace these JS built-ins.
        failureCategory = "provider_exception";
        const session = await page.createCDPSession();
        const { frameTree } = await session.send("Page.getFrameTree");
        const { executionContextId } = await session.send(
          "Page.createIsolatedWorld",
          {
            frameId: frameTree.frame.id,
            worldName: "openseo-render-snapshot",
          },
        );
        const snapshot = await session.send("Runtime.evaluate", {
          contextId: executionContextId,
          returnByValue: true,
          timeout: Math.max(1, deadline - Date.now()),
          // Fixed code in an isolated world: page scripts cannot replace these
          // built-ins to send an unbounded value over the CDP connection.
          expression: `new TextDecoder().decode(new TextEncoder().encode(document.documentElement?.outerHTML ?? "").subarray(0, ${MAX_HTML_BYTES}), { stream: true })`,
        });
        failureCategory = "invalid_response";
        if (snapshot.exceptionDetails) return null;
        const html = z.string().parse(snapshot.result.value);
        failureCategory = "unusable_html";
        if (blockedNavigation) throw new RenderingNavigationError();
        const finalUrl = page.url();
        if (
          normalizeUrl(response.url()) !== normalizeUrl(url) ||
          normalizeUrl(finalUrl) !== normalizeUrl(url)
        )
          throw new RenderingNavigationError();
        const usable = usableHtml(url, finalUrl, html);
        const mitigated = Boolean(response.headers()["cf-mitigated"]?.trim());
        if (classifyFetch(status, mitigated, usable.slice(0, 4_000)) !== "ok")
          return null;
        failureCategory = null;
        return { html: usable, status };
      })(),
    ]);
  } catch (error) {
    if (blockedNavigation || error instanceof RenderingNavigationError) {
      failureCategory = "unusable_html";
      throw new RenderingNavigationError();
    }
    return null;
  } finally {
    expired = true;
    clearTimeout(timer);
    if (failureCategory)
      logRenderFailure(auditId, "cloudflare", failureCategory, httpStatus);
    if (browser) await closeBrowser(browser);
    try {
      transport.socket?.close();
    } catch {
      // The SDK may have closed it already. Never log transport exceptions.
    }
  }
}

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
    const page = await renderWithCloudflare(
      url,
      options.browser,
      options.auditId,
    );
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
