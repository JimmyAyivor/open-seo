import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RenderedPageService } from "./rendered-page";
import type * as UrlPolicy from "./url-policy";
import { isAuditRenderingAllowed } from "./rendering-policy";

vi.mock("./url-policy", async (original) => ({
  ...(await original<typeof UrlPolicy>()),
  normalizeAndValidateStartUrl: async (url: string) => url,
}));

const target = "https://example.com/?token=synthetic-secret";

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected fetch"),
  );
  for (const level of ["info", "warn", "error", "log", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

it.each([
  ["context", 200, "provider_exception"],
  ["context", 429, "provider_http_error"],
])(
  "classifies a %s HTTP %s response whose body aborts as %s",
  async (provider, httpStatus, failureCategory) => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(
            new DOMException(
              `Authorization: Bearer synthetic-secret ${target}`,
              "AbortError",
            ),
          );
        },
      }),
      { status: httpStatus },
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    const usage = { cloudflareAttempts: 0, contextCredits: 0 };

    await expect(
      RenderedPageService.renderPage(target, {
        contextApiKey: "test-key",
        auditId: "audit",
        usage,
      }),
    ).rejects.toThrow("Unable to render this page");

    expect(usage).toEqual({
      cloudflareAttempts: 0,
      contextCredits: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      vi
        .mocked(console.info)
        .mock.calls.filter(([event]) => event !== "site_audit:render_stage"),
    ).toEqual([
      [
        "site_audit:render_failure",
        { auditId: "audit", provider, failureCategory, httpStatus },
      ],
      [
        "site_audit:render",
        {
          auditId: "audit",
          provider,
          outcome: "error",
          httpStatus,
          creditsUsed: 0,
        },
      ],
    ]);
    for (const level of ["warn", "error", "log", "debug"] as const) {
      expect(console[level]).not.toHaveBeenCalled();
    }
  },
);

const url = target;
const html = "<html><title>Rendered</title></html>";
function context(extra: Record<string, unknown> = {}) {
  return Response.json({
    success: true,
    type: "html",
    html,
    metadata: { finalUrl: url },
    finalDOMState: "loaded",
    key_metadata: { credits_consumed: 1 },
    ...extra,
  });
}
function render(options: { contextApiKey: string }) {
  const usage = { cloudflareAttempts: 0, contextCredits: 0 };
  return {
    usage,
    page: RenderedPageService.renderPage(url, {
      ...options,
      auditId: "audit",
      usage,
    }),
  };
}
it.each([
  [{ success: false }, "invalid_response"],
  [{ finalDOMState: "loading" }, "invalid_response"],
  [{ type: "pdf" }, "invalid_response"],
  [{ metadata: { finalUrl: "https://elsewhere.example/" } }, "unusable_html"],
  [{ html: " " }, "unusable_html"],
])(
  "rejects invalid Context output while retaining reported credits: %o",
  async (extra, category) => {
    vi.mocked(fetch).mockResolvedValue(context(extra));
    const run = render({ contextApiKey: "test-key" });
    await expect(run.page).rejects.toThrow("Unable to render");
    expect(run.usage.contextCredits).toBe(1);
    expect(console.info).toHaveBeenCalledWith("site_audit:render_failure", {
      auditId: "audit",
      provider: "context",
      failureCategory: category,
      httpStatus: 200,
    });
  },
);
it("preserves the Context request contract and missing-usage default", async () => {
  vi.mocked(fetch).mockResolvedValue(context({ key_metadata: undefined }));
  const run = render({ contextApiKey: "test-key" });
  expect(await run.page).toEqual({ html, status: null });
  expect(run.usage.contextCredits).toBe(1);
  const [endpoint, options] = vi.mocked(fetch).mock.calls[0];
  expect(endpoint).toBeInstanceOf(URL);
  expect(endpoint instanceof URL ? endpoint.href : "").toContain(
    "https://api.context.dev/v1/web/scrape/html?",
  );
  expect(options?.headers).toEqual({ Authorization: "Bearer test-key" });
  expect(options?.signal).toBeInstanceOf(AbortSignal);
});
describe("rendering availability", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("requires a configured provider", async () => {
    vi.stubEnv("AUTH_MODE", "cloudflare_access");
    expect(await isAuditRenderingAllowed()).toBe(false);
    vi.stubEnv("CONTEXT_API_KEY", "test-key");
    expect(await isAuditRenderingAllowed()).toBe(true);
    vi.stubEnv("CONTEXT_API_KEY", "");
    vi.stubEnv("AUDIT_BROWSER_RENDERING", "true");
    expect(await isAuditRenderingAllowed()).toBe(true);
  });
});
