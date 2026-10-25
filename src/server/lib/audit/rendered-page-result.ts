import { normalizeUrl } from "./url-utils";
import { MAX_HTML_BYTES, truncateToBytes } from "./html-response";

/**
 * The rendered HTML to analyze: the same first 1 MiB the direct crawl keeps,
 * which still holds the metadata and navigation the audit reads.
 */
export function usableHtml(url: string, finalUrl: string, html: string) {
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

export type RenderFailureCategory =
  | "provider_http_error"
  | "provider_exception"
  | "invalid_response"
  | "unusable_html"
  | "origin_http_error";

export function logRenderFailure(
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
