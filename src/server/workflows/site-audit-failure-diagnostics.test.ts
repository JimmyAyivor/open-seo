import { beforeEach, expect, it, vi } from "vitest";
import type * as UrlPolicy from "@/server/lib/audit/url-policy";
import { createCrawlThrottle } from "@/server/lib/audit/crawl-throttle";
import { RenderedPageService } from "@/server/lib/audit/rendered-page";
import { crawlPage } from "./site-audit-workflow-helpers";

vi.mock("cloudflare:workers", () => ({ env: {} }));

vi.mock("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      throw new Error("synthetic-secret");
    },
  },
}));
vi.mock("@/server/lib/audit/url-policy", async (original) => ({
  ...(await original<typeof UrlPolicy>()),
  normalizeAndValidateStartUrl: async (url: string) => url,
}));

const target = "https://example.com/page?token=synthetic-secret";
const auditId = "f442583b-8ea9-4e57-99de-70a337c98ff2";
const privatePayload = `Authorization: Bearer synthetic-secret ${target} <html>private page</html>`;

beforeEach(() => {
  for (const level of ["info", "warn", "error", "log", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

it.each(["fetch", "body", "render"] as const)(
  "keeps %s failures private and correlated with the audit",
  async (stage) => {
    const error = new Error(privatePayload);
    error.stack = `Error: ${privatePayload}\n    at ${target}`;
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        if (stage === "fetch") throw error;
        return new Response(
          stage === "body"
            ? new ReadableStream({
                start(controller) {
                  controller.error(error);
                },
              })
            : "<html>Original page</html>",
          { headers: { "content-type": "text/html" } },
        );
      });
    const browser = { fetch: vi.fn().mockRejectedValue(error) };
    const usage = { cloudflareAttempts: 0, contextCredits: 0 };
    const page = await crawlPage(
      target,
      0,
      false,
      createCrawlThrottle(Date.now() + 90_000),
      {
        auditId,
        render: (url) =>
          RenderedPageService.renderPage(url, { browser, auditId, usage }),
      },
    );

    expect(page).toMatchObject({
      statusCode: 0,
      fetchClass: "error",
      isHtml: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(browser.fetch).not.toHaveBeenCalled();
    expect(usage).toEqual({
      cloudflareAttempts: stage === "render" ? 1 : 0,
      contextCredits: 0,
    });
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ["site_audit:crawl_failure", { auditId, failureCategory: "page_error" }],
    ]);
    expect(
      vi
        .mocked(console.info)
        .mock.calls.filter(([event]) => event !== "site_audit:render_stage"),
    ).toEqual(
      stage === "render"
        ? [
            [
              "site_audit:render_failure",
              {
                auditId,
                provider: "cloudflare",
                failureCategory: "provider_exception",
              },
            ],
            [
              "site_audit:render",
              { auditId, provider: "cloudflare", outcome: "fallback" },
            ],
          ]
        : [],
    );
    for (const level of ["error", "log", "debug"] as const) {
      expect(console[level]).not.toHaveBeenCalled();
    }
  },
);
