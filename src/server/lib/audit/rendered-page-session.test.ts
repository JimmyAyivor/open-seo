import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import type * as UrlPolicy from "./url-policy";
import { RenderedPageService } from "./rendered-page";

const mocks = vi.hoisted(() => ({
  launch: vi.fn<(binding: BrowserWorker) => Promise<never>>(),
}));
vi.mock("@cloudflare/puppeteer", () => ({ default: { launch: mocks.launch } }));
vi.mock("./url-policy", async (original) => ({
  ...(await original<typeof UrlPolicy>()),
  normalizeAndValidateStartUrl: async (url: string) => url,
}));
const binding = { fetch: vi.fn<typeof fetch>() };
function render(options = { browser: binding }) {
  return {
    page: RenderedPageService.renderPage(
      "https://example.com/?token=synthetic-secret",
      {
        ...options,
        auditId: "audit",
        usage: { cloudflareAttempts: 0, contextCredits: 0 },
      },
    ),
  };
}
beforeEach(() => {
  binding.fetch.mockRejectedValue(new Error("Unexpected binding fetch"));
  mocks.launch.mockRejectedValue(new Error("Unexpected launch"));
  for (const level of ["info", "warn", "error", "log", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  for (const level of ["info", "warn", "error", "log", "debug"] as const)
    expect(JSON.stringify(vi.mocked(console[level]).mock.calls)).not.toContain(
      "synthetic-secret",
    );
  vi.useRealTimers();
});
it.each([
  [
    "malformed JSON",
    () => new Response("synthetic-secret"),
    "invalid_response",
  ],
  [
    "invalid acquire schema",
    () => Response.json({ sessionId: null }),
    "invalid_response",
  ],
  [
    "body read failure",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("synthetic-secret"));
          },
        }),
      ),
    "provider_exception",
  ],
] as const)(
  "classifies an SDK acquire %s without exposing it",
  async (_case, response, category) => {
    binding.fetch.mockResolvedValue(response());
    mocks.launch.mockImplementation(async (browser) => {
      await browser.fetch("https://fake.host/v1/devtools/browser", {
        method: "POST",
      });
      throw new Error("Expected validation to reject");
    });
    await expect(render({ browser: binding }).page).rejects.toThrow(
      "Unable to render",
    );
    expect(console.info).toHaveBeenCalledWith("site_audit:render_failure", {
      auditId: "audit",
      provider: "cloudflare",
      failureCategory: category,
      httpStatus: 200,
    });
  },
);

it("disconnects the upgraded transport when SDK initialization never returns a browser", async () => {
  vi.useFakeTimers();
  const socket = { close: vi.fn() };
  // Node Response cannot construct status 101; model the Workers upgrade fields.
  const upgrade = new Response(null);
  Object.defineProperties(upgrade, {
    status: { value: 101 },
    webSocket: { value: socket },
  });
  binding.fetch
    .mockResolvedValueOnce(Response.json({ sessionId: "session" }))
    .mockResolvedValueOnce(upgrade);
  mocks.launch.mockImplementation(async (browser) => {
    const acquired = await browser.fetch(
      "https://fake.host/v1/devtools/browser",
      { method: "POST" },
    );
    expect(await acquired.json()).toEqual({ sessionId: "session" });
    await browser.fetch("https://fake.host/v1/devtools/browser/session", {
      headers: { Upgrade: "websocket" },
    });
    return new Promise(() => {});
  });
  const result = expect(render().page).rejects.toThrow("Unable to render");
  await vi.advanceTimersByTimeAsync(10_000);
  await result;
  expect(socket.close).toHaveBeenCalledTimes(1);
});

it("preserves a known provider HTTP error when coordinator persistence fails", async () => {
  mocks.launch.mockImplementation(async (browser) => {
    await browser.fetch("https://fake.host/v1/devtools/browser", {
      method: "POST",
    });
    throw new Error("Unexpected success");
  });
  await expect(
    RenderedPageService.renderPage("https://example.com/", {
      browser: binding,
      auditId: "audit",
      usage: { cloudflareAttempts: 0, contextCredits: 0 },
      acquireBrowser: async () => ({ kind: "failed", httpStatus: 429 }),
    }),
  ).rejects.toThrow("Unable to render");
  expect(console.info).toHaveBeenCalledWith("site_audit:render_failure", {
    auditId: "audit",
    provider: "cloudflare",
    failureCategory: "provider_http_error",
    httpStatus: 429,
  });
});
