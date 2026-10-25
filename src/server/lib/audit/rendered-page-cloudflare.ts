import { z } from "zod";
import type { Browser, BrowserWorker } from "@cloudflare/puppeteer";
import { CLOUDFLARE_RENDER_TIMEOUT_MS } from "@/shared/audit-rendering";
import { classifyFetch } from "./classify-fetch";
import { MAX_HTML_BYTES, readTextUpTo } from "./html-response";
import { normalizeUrl } from "./url-utils";
import { isCrawlableUrl, normalizeAndValidateStartUrl } from "./url-policy";
import {
  usableHtml,
  logRenderFailure,
  type RenderedPage,
  type RenderFailureCategory,
} from "./rendered-page-result";
import {
  BROWSER_ACQUISITION_TIMEOUT_MS,
  BROWSER_KEEP_ALIVE_MS,
  BrowserAcquisitionBlockedError,
  BrowserAcquisitionDeferredError,
  type BrowserAcquisitionResult,
} from "./browser-acquisition";
const sessionSchema = z.object({ sessionId: z.string().min(1) });

// A denied navigation must not be retried by a provider without interception.
class RenderingNavigationError extends Error {
  constructor() {
    super("Rendering navigation was blocked");
  }
}

type RenderStage =
  | "acquisition"
  | "cdp_initialization"
  | "page_setup"
  | "navigation"
  | "dom_extraction"
  | "cleanup";
type StageOutcome =
  | "ok"
  | "error"
  | "timeout"
  | "rejected"
  | "deferred"
  | "unknown";
function logRenderStage(
  auditId: string | undefined,
  stage: RenderStage,
  outcome: StageOutcome,
) {
  console.info("site_audit:render_stage", {
    auditId,
    provider: "cloudflare",
    stage,
    outcome,
  });
}

async function closeBrowser(browser: Browser): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disconnect: Promise<void> | undefined;
  const disconnectOnce = () =>
    (disconnect ??= browser.disconnect().catch(() => {}));
  try {
    return await Promise.race([
      (async () => {
        let closed = false;
        try {
          const session = await browser.target().createCDPSession();
          await session.send("Browser.close");
          closed = true;
        } catch {
          // Do not expose SDK errors or infer that a disconnected session closed.
        } finally {
          await disconnectOnce();
        }
        return closed;
      })(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          void disconnectOnce();
          resolve(false);
        }, 1_000);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Browser protocol supplies the final URL; Quick Action metadata does not. */
export async function renderWithCloudflare(
  url: string,
  binding: BrowserWorker,
  auditId: string | undefined,
  acquireBrowser:
    | ((deadline: number) => Promise<BrowserAcquisitionResult>)
    | undefined,
): Promise<RenderedPage | null> {
  let failureCategory: RenderFailureCategory | null = "provider_exception";
  let httpStatus: number | null = null;
  let browser: Browser | undefined;
  const transport: { socket: Pick<WebSocket, "close"> | null } = {
    socket: null,
  };
  let expired = false;
  let blockedNavigation = false;
  let deadline = 0;
  let stage: RenderStage | undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout: ((error: Error) => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const finishStage = (outcome: StageOutcome) => {
    clearTimeout(timer);
    if (stage) logRenderStage(auditId, stage, outcome);
    stage = undefined;
  };
  const checkActive = () => {
    if (expired) throw new Error("Rendering timed out");
  };
  const beginStage = (next: RenderStage, budget: number) => {
    checkActive();
    finishStage("ok");
    stage = next;
    deadline = Date.now() + budget;
    timer = setTimeout(() => {
      expired = true;
      timedOut = true;
      rejectTimeout?.(new Error("Rendering timed out"));
    }, budget);
  };
  beginStage("acquisition", BROWSER_ACQUISITION_TIMEOUT_MS);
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
              let response: Response;
              if (init?.method === "POST" && acquireBrowser) {
                const admission = await acquireBrowser(deadline);
                if (admission.kind === "deferred")
                  throw new BrowserAcquisitionDeferredError(admission.resumeAt);
                if (admission.kind === "blocked")
                  throw new BrowserAcquisitionBlockedError();
                if (admission.kind === "failed") {
                  httpStatus = admission.httpStatus ?? null;
                  if (
                    httpStatus !== null &&
                    (httpStatus < 200 || httpStatus >= 300)
                  )
                    failureCategory = "provider_http_error";
                  throw new Error("Browser acquisition failed");
                }
                response = new Response(admission.body, {
                  status: admission.status,
                });
              } else {
                response = await binding.fetch(input, {
                  ...init,
                  signal: AbortSignal.timeout(
                    Math.max(1, deadline - Date.now()),
                  ),
                });
              }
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
                beginStage("cdp_initialization", 10_000);
                return Response.json(session);
              }
              return response;
            },
          },
          {
            keep_alive: BROWSER_KEEP_ALIVE_MS,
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
        beginStage("page_setup", 5_000);
        const page = await browser.newPage();
        checkActive();
        await page.setCacheEnabled(false);
        checkActive();
        await page.setBypassServiceWorker(true);
        checkActive();
        await page.setRequestInterception(true);
        checkActive();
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
        beginStage("navigation", CLOUDFLARE_RENDER_TIMEOUT_MS);
        const response = await page.goto(url, {
          waitUntil: "networkidle2",
          timeout: CLOUDFLARE_RENDER_TIMEOUT_MS,
        });
        checkActive();
        finishStage("ok");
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
        beginStage("dom_extraction", 5_000);
        const session = await page.createCDPSession();
        checkActive();
        const { frameTree } = await session.send("Page.getFrameTree");
        checkActive();
        const { executionContextId } = await session.send(
          "Page.createIsolatedWorld",
          {
            frameId: frameTree.frame.id,
            worldName: "openseo-render-snapshot",
          },
        );
        checkActive();
        const snapshot = await session.send("Runtime.evaluate", {
          contextId: executionContextId,
          returnByValue: true,
          timeout: Math.max(1, deadline - Date.now()),
          // Fixed code in an isolated world: page scripts cannot replace these
          // built-ins to send an unbounded value over the CDP connection.
          expression: `new TextDecoder().decode(new TextEncoder().encode(document.documentElement?.outerHTML ?? "").subarray(0, ${MAX_HTML_BYTES}), { stream: true })`,
        });
        checkActive();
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
    if (
      error instanceof BrowserAcquisitionDeferredError ||
      error instanceof BrowserAcquisitionBlockedError
    ) {
      failureCategory = null;
      finishStage(
        error instanceof BrowserAcquisitionDeferredError ? "deferred" : "error",
      );
      throw error;
    }
    if (blockedNavigation || error instanceof RenderingNavigationError) {
      failureCategory = "unusable_html";
      throw new RenderingNavigationError();
    }
    return null;
  } finally {
    expired = true;
    finishStage(
      timedOut
        ? "timeout"
        : failureCategory === null
          ? "ok"
          : ["provider_exception", "provider_http_error"].includes(
                failureCategory,
              )
            ? "error"
            : "rejected",
    );
    if (failureCategory)
      logRenderFailure(auditId, "cloudflare", failureCategory, httpStatus);
    let cleaned: StageOutcome = browser
      ? (await closeBrowser(browser))
        ? "ok"
        : "unknown"
      : "unknown";
    try {
      transport.socket?.close();
    } catch {
      cleaned = "error";
    }
    logRenderStage(auditId, "cleanup", cleaned);
  }
}
