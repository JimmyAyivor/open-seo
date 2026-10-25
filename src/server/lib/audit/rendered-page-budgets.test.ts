import { runInNewContext } from "node:vm";
import { MAX_HTML_BYTES } from "./html-response";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import { RenderedPageService } from "./rendered-page";
import {
  BrowserAcquisitionDeferredError,
  BrowserAcquisitionBlockedError,
} from "./browser-acquisition";
import type * as UrlPolicy from "./url-policy";

const mocks = vi.hoisted(() => {
  const evaluate =
    vi.fn<
      (method: string, options?: Record<string, unknown>) => Promise<unknown>
    >();
  const page = {
    setCacheEnabled: vi.fn(),
    setBypassServiceWorker: vi.fn(),
    setRequestInterception: vi.fn(),
    on: vi.fn(),
    mainFrame: vi.fn(),
    url: vi.fn(),
    createCDPSession: async () => ({ send: evaluate }),
    goto: vi.fn<
      (
        url: string,
        options: { timeout: number; waitUntil: string },
      ) => Promise<ReturnType<typeof origin>>
    >(),
  };
  const send = vi.fn(),
    browser = {
      newPage: vi.fn(),
      disconnect: vi.fn(),
      target: () => ({ createCDPSession: async () => ({ send }) }),
    };
  return {
    evaluate,
    page,
    browser,
    send,
    launch: vi.fn<(binding: BrowserWorker) => Promise<typeof browser>>(),
  };
});
vi.mock("@cloudflare/puppeteer", () => ({ default: { launch: mocks.launch } }));
vi.mock("./url-policy", async (original) => ({
  ...(await original<typeof UrlPolicy>()),
  normalizeAndValidateStartUrl: async (url: string) => url,
}));
const url = "https://example.com/?token=synthetic-secret";
const html = "<html><title>Rendered</title></html>";
const binding = { fetch: vi.fn<typeof fetch>() };
function origin() {
  return { status: () => 200, url: () => url, headers: () => ({}) };
}
function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function hang() {
  return new Promise<never>(() => {});
}
function render(options: { browser: BrowserWorker } = { browser: binding }) {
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
beforeEach(() => {
  binding.fetch.mockImplementation(async () =>
    Response.json({ sessionId: "session" }),
  );
  mocks.launch.mockImplementation(async (browser) => {
    await browser.fetch("https://fake.host/v1/devtools/browser", {
      method: "POST",
    });
    return mocks.browser;
  });
  mocks.browser.newPage.mockResolvedValue(mocks.page);
  mocks.browser.disconnect.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.page.goto.mockResolvedValue(origin());
  mocks.page.url.mockReturnValue(url);
  mocks.evaluate.mockImplementation(async (method) =>
    method === "Page.getFrameTree"
      ? { frameTree: { frame: { id: "frame" } } }
      : method === "Page.createIsolatedWorld"
        ? { executionContextId: 1 }
        : { result: { value: html } },
  );
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("synthetic-secret"),
  );
  for (const level of ["info", "error", "warn", "debug", "log"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  for (const level of ["info", "error", "warn", "debug", "log"] as const)
    expect(JSON.stringify(vi.mocked(console[level]).mock.calls)).not.toContain(
      "synthetic-secret",
    );
  vi.useRealTimers();
});

it("gives navigation its full 20 seconds after separately bounded acquisition, CDP and page setup", async () => {
  vi.useFakeTimers();
  mocks.launch.mockImplementation(async (browser) => {
    await delay(9_000);
    await browser.fetch("https://fake.host/v1/devtools/browser", {
      method: "POST",
    });
    await delay(9_000);
    return mocks.browser;
  });
  mocks.browser.newPage.mockImplementation(async () => {
    await delay(4_000);
    return mocks.page;
  });
  mocks.page.goto.mockImplementation(async (_url, options) => {
    expect(options.timeout).toBe(20_000);
    await delay(19_000);
    return origin();
  });
  const run = render();
  await vi.advanceTimersByTimeAsync(41_000);
  expect(await run.page).toEqual({ html, status: 200 });
  expect(run.usage).toEqual({ cloudflareAttempts: 1, contextCredits: 0 });
  for (const stage of [
    "acquisition",
    "cdp_initialization",
    "page_setup",
    "navigation",
    "dom_extraction",
    "cleanup",
  ])
    expect(console.info).toHaveBeenCalledWith("site_audit:render_stage", {
      auditId: "audit",
      provider: "cloudflare",
      stage,
      outcome: "ok",
    });
});

it.each([
  ["acquisition", 10_000],
  ["cdp_initialization", 10_000],
  ["page_setup", 5_000],
  ["navigation", 20_000],
  ["dom_extraction", 5_000],
] as const)(
  "bounds a stalled %s without exposing errors or retrying",
  async (stage, budget) => {
    vi.useFakeTimers();
    if (stage === "acquisition") mocks.launch.mockImplementation(hang);
    if (stage === "cdp_initialization")
      mocks.launch.mockImplementation(async (browser) => {
        await browser.fetch("https://fake.host/v1/devtools/browser", {
          method: "POST",
        });
        return hang();
      });
    if (stage === "page_setup") mocks.browser.newPage.mockImplementation(hang);
    if (stage === "navigation") mocks.page.goto.mockImplementation(hang);
    if (stage === "dom_extraction") mocks.evaluate.mockImplementation(hang);
    const run = render({ browser: binding });
    const rejected = expect(run.page).rejects.toThrow("Unable to render");
    await vi.advanceTimersByTimeAsync(budget);
    await rejected;
    expect(mocks.launch).toHaveBeenCalledTimes(1);
    expect(console.info).toHaveBeenCalledWith("site_audit:render_stage", {
      auditId: "audit",
      provider: "cloudflare",
      stage,
      outcome: "timeout",
    });
  },
);

it.each(["deferred", "blocked"] as const)(
  "does not charge or fall back when admission is %s without dispatch",
  async (kind) => {
    const usage = { cloudflareAttempts: 0, contextCredits: 0 };
    const page = RenderedPageService.renderPage(url, {
      browser: binding,
      auditId: "audit",
      contextApiKey: "test-key",
      usage,
      acquireBrowser: async () =>
        kind === "deferred" ? { kind, resumeAt: 20_000 } : { kind },
    });
    await expect(page).rejects.toBeInstanceOf(
      kind === "deferred"
        ? BrowserAcquisitionDeferredError
        : BrowserAcquisitionBlockedError,
    );
    expect(binding.fetch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(usage).toEqual({ cloudflareAttempts: 0, contextCredits: 0 });
  },
);
it("bounds a stalled disconnect without changing successful page accounting", async () => {
  vi.useFakeTimers();
  mocks.browser.disconnect.mockImplementation(hang);
  const run = render();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await run.page).toEqual({ html, status: 200 });
  expect(run.usage).toEqual({ cloudflareAttempts: 1, contextCredits: 0 });
  expect(console.info).toHaveBeenCalledWith("site_audit:render_stage", {
    auditId: "audit",
    provider: "cloudflare",
    stage: "cleanup",
    outcome: "unknown",
  });
});

it("bounds the serialized HTML inside the isolated realm", async () => {
  const run = render();
  await run.page;
  expect(mocks.evaluate).toHaveBeenCalledWith("Page.createIsolatedWorld", {
    frameId: "frame",
    worldName: "openseo-render-snapshot",
  });
  const options = mocks.evaluate.mock.calls.find(
    ([method]) => method === "Runtime.evaluate",
  )?.[1];
  expect(options).toMatchObject({ contextId: 1, returnByValue: true });
  if (typeof options?.expression !== "string")
    throw new Error("Missing snapshot expression");
  const serialized: unknown = runInNewContext(options.expression, {
    TextEncoder,
    TextDecoder,
    document: { documentElement: { outerHTML: "é".repeat(MAX_HTML_BYTES) } },
  });
  if (typeof serialized !== "string") throw new Error("Invalid snapshot");
  expect(new TextEncoder().encode(serialized).byteLength).toBe(MAX_HTML_BYTES);
});
