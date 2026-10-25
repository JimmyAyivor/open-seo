import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RenderedPageService } from "./rendered-page";
import { MAX_HTML_BYTES } from "./html-response";
import { normalizeAndValidateStartUrl } from "./url-policy";
import type * as UrlPolicy from "./url-policy";
import type { BrowserWorker } from "@cloudflare/puppeteer";

const mocks = vi.hoisted(() => {
  const evaluate =
    vi.fn<
      (method: string, options?: Record<string, unknown>) => Promise<unknown>
    >();
  const frame = {};
  const page = {
    setCacheEnabled: vi.fn(),
    setBypassServiceWorker: vi.fn(),
    setRequestInterception:
      vi.fn<
        (
          event: string,
          handler: (req: ReturnType<typeof request>) => Promise<void>,
        ) => void
      >(),
    on: vi.fn<
      (
        event: string,
        handler: (req: ReturnType<typeof request>) => Promise<void>,
      ) => void
    >(),
    goto: vi.fn<
      (
        url: string,
        options: { waitUntil: string; timeout: number },
      ) => Promise<ReturnType<typeof origin> | null>
    >(),
    mainFrame: () => frame,
    createCDPSession: async () => ({ send: evaluate }),
    url: vi.fn(),
  };
  const send = vi.fn();
  const browser = {
    newPage: vi.fn(),
    disconnect: vi.fn(),
    target: () => ({ createCDPSession: async () => ({ send }) }),
  };
  return {
    launch:
      vi.fn<
        (binding: BrowserWorker, options: unknown) => Promise<typeof browser>
      >(),
    page,
    browser,
    evaluate,
    send,
    frame,
  };
});
vi.mock("@cloudflare/puppeteer", () => ({ default: { launch: mocks.launch } }));
vi.mock("./url-policy", async (original) => ({
  ...(await original<typeof UrlPolicy>()),
  normalizeAndValidateStartUrl: vi.fn(),
}));
const url = "https://example.com/page?token=synthetic-secret";
const html =
  "<html><head><title>Rendered</title></head><body>Loaded content</body></html>";
const secret = `Authorization: Bearer synthetic-secret ${url}`;
const binding = { fetch: vi.fn<typeof fetch>() };
function origin(
  status = 200,
  finalUrl = url,
  headers: Record<string, string> = {},
) {
  // Puppeteer's HTTPResponse reports origin status/URL through CDP. There is
  // no invented Quick Action meta.finalUrl field in this success fixture.
  return { status: () => status, url: () => finalUrl, headers: () => headers };
}
function context(extra: Record<string, unknown> = {}, status = 200) {
  return Response.json(
    {
      success: true,
      type: "html",
      html,
      metadata: { finalUrl: url },
      finalDOMState: "loaded",
      key_metadata: { credits_consumed: 1 },
      ...extra,
    },
    { status },
  );
}
function render(
  options: { browser?: typeof binding; contextApiKey?: string } = {
    browser: binding,
    contextApiKey: "test-key",
  },
  target = url,
) {
  const usage = { cloudflareAttempts: 0, contextCredits: 0 };
  return {
    usage,
    page: RenderedPageService.renderPage(target, {
      ...options,
      auditId: "audit",
      usage,
    }),
  };
}
function request(target: string, navigation = true) {
  return {
    url: () => target,
    isNavigationRequest: () => navigation,
    frame: () => mocks.frame,
    abort: vi.fn().mockResolvedValue(undefined),
    continue: vi.fn().mockResolvedValue(undefined),
  };
}
async function intercept(req: ReturnType<typeof request>) {
  const handler = mocks.page.on.mock.calls.find(
    ([event]) => event === "request",
  )?.[1];
  if (!handler) throw new Error("Missing request interceptor");
  await handler(req);
}
beforeEach(() => {
  vi.mocked(normalizeAndValidateStartUrl).mockImplementation(
    async (value) => value,
  );
  mocks.launch.mockResolvedValue(mocks.browser);
  mocks.browser.newPage.mockResolvedValue(mocks.page);
  mocks.browser.disconnect.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.page.goto.mockResolvedValue(origin());
  mocks.page.url.mockReturnValue(url);
  mocks.evaluate.mockImplementation(async (method) => {
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "frame" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
    return { result: { value: html } };
  });
  binding.fetch.mockRejectedValue(new Error("Unexpected binding fetch"));
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected fetch"),
  );
  for (const level of ["info", "warn", "error", "log", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  for (const level of ["info", "warn", "error", "log", "debug"] as const) {
    expect(JSON.stringify(vi.mocked(console[level]).mock.calls)).not.toContain(
      "synthetic-secret",
    );
  }
  vi.useRealTimers();
});
it("renders through the existing binding without depending on Quick Action metadata", async () => {
  const run = render();
  expect(await run.page).toEqual({ html, status: 200 });
  expect(run.usage).toEqual({ cloudflareAttempts: 1, contextCredits: 0 });
  expect(fetch).not.toHaveBeenCalled();
  expect(mocks.launch.mock.calls[0][1]).toEqual({
    keep_alive: 10_000,
    recording: false,
    guardrails: {
      allowedDomains: ["example.com"],
      allowedDomainSets: ["common-cdns"],
    },
  });
  expect(mocks.page.goto.mock.calls[0][0]).toBe(url);
  expect(mocks.page.goto.mock.calls[0][1].waitUntil).toBe("networkidle2");
  expect(mocks.page.goto.mock.calls[0][1].timeout).toBeLessThanOrEqual(20_000);
  expect(mocks.page.setRequestInterception).toHaveBeenCalledWith(true);
  expect(mocks.page.setBypassServiceWorker).toHaveBeenCalledWith(true);
  expect(mocks.page.setCacheEnabled).toHaveBeenCalledWith(false);
  expect(mocks.send).toHaveBeenCalledWith("Browser.close");
  expect(mocks.browser.disconnect).toHaveBeenCalledTimes(1);
  expect(console.info).toHaveBeenCalledExactlyOnceWith("site_audit:render", {
    auditId: "audit",
    provider: "cloudflare",
    outcome: "ok",
  });
});
it.each([
  ["origin error", 503, html, {}, "origin_http_error"],
  ["empty origin error", 503, "", {}, "origin_http_error"],
  ["empty page", 200, "  ", {}, "unusable_html"],
  ["challenge", 200, "<title>Just a moment...</title>", {}, "unusable_html"],
  ["mitigated", 200, html, { "cf-mitigated": "challenge" }, "unusable_html"],
  ["status zero", 0, html, {}, "unusable_html"],
] as const)(
  "falls back once for %s and accounts for both providers",
  async (_name, status, body, headers, category) => {
    mocks.page.goto.mockResolvedValue(origin(status, url, headers));
    mocks.evaluate.mockImplementation(async (method) => {
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "frame" } } };
      if (method === "Page.createIsolatedWorld")
        return { executionContextId: 1 };
      return { result: { value: body } };
    });
    vi.mocked(fetch).mockResolvedValue(context());
    const run = render();
    expect(await run.page).toEqual({ html, status: null });
    expect(run.usage).toEqual({ cloudflareAttempts: 1, contextCredits: 1 });
    expect(mocks.launch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(console.info).toHaveBeenCalledWith("site_audit:render_failure", {
      auditId: "audit",
      provider: "cloudflare",
      failureCategory: category,
      httpStatus: status,
    });
  },
);
it.each([null, origin(Number.NaN)])(
  "rejects missing or malformed navigation responses",
  async (response) => {
    mocks.page.goto.mockResolvedValue(response);
    await expect(render({ browser: binding }).page).rejects.toThrow(
      "Unable to render",
    );
    expect(console.info).toHaveBeenCalledWith("site_audit:render_failure", {
      auditId: "audit",
      provider: "cloudflare",
      failureCategory: "invalid_response",
    });
  },
);
it("classifies provider HTTP failures without logging the SDK exception", async () => {
  binding.fetch.mockResolvedValue(new Response(secret, { status: 429 }));
  mocks.launch.mockImplementation(async (browser) => {
    await browser.fetch("https://browser.internal/v1/acquire");
    throw new Error(secret);
  });
  const run = render({ browser: binding });
  await expect(run.page).rejects.toThrow("Unable to render");
  expect(run.usage.cloudflareAttempts).toBe(1);
  expect(console.info).toHaveBeenCalledWith("site_audit:render_failure", {
    auditId: "audit",
    provider: "cloudflare",
    failureCategory: "provider_http_error",
    httpStatus: 429,
  });
});
it("bounds a hung navigation, closes the session and falls back without retrying", async () => {
  vi.useFakeTimers();
  mocks.page.goto.mockImplementation(() => new Promise(() => {}));
  vi.mocked(fetch).mockResolvedValue(context());
  const run = render();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await run.page).toEqual({ html, status: null });
  expect(mocks.launch).toHaveBeenCalledTimes(1);
  expect(mocks.send).toHaveBeenCalledWith("Browser.close");
  expect(run.usage).toEqual({ cloudflareAttempts: 1, contextCredits: 1 });
});
it("keeps cleanup errors private without losing a successful page", async () => {
  mocks.send.mockRejectedValue(new Error(secret));
  expect(await render().page).toEqual({ html, status: 200 });
  expect(mocks.browser.disconnect).toHaveBeenCalledTimes(1);
  expect(console.log).not.toHaveBeenCalled();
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
it.each([
  "https://example.com/other",
  "https://other.example/",
  "http://127.0.0.1/",
  "http://169.254.169.254/",
  "http://[::1]/",
  "https://user:password@example.com/",
  "file:///etc/passwd",
])(
  "blocks navigation to %s before sending it and does not fall back",
  async (target) => {
    const req = request(target);
    mocks.page.goto.mockImplementation(async () => {
      await intercept(req);
      throw new Error(secret);
    });
    const run = render();
    await expect(run.page).rejects.toThrow("Rendering navigation was blocked");
    expect(req.abort).toHaveBeenCalledTimes(1);
    expect(req.continue).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(run.usage).toEqual({ cloudflareAttempts: 1, contextCredits: 0 });
  },
);
it("checks public subresources before allowing them and aborts private ones", async () => {
  const good = request("https://example.com/app.js", false),
    bad = request("http://10.0.0.1/private", false);
  mocks.page.goto.mockImplementation(async () => {
    await intercept(good);
    await intercept(bad);
    return origin();
  });
  await render().page;
  expect(normalizeAndValidateStartUrl).toHaveBeenCalledWith(good.url(), {
    requirePublicDns: true,
  });
  expect(good.continue).toHaveBeenCalledTimes(1);
  expect(bad.continue).not.toHaveBeenCalled();
  expect(bad.abort).toHaveBeenCalledTimes(1);
});
it("blocks a target whose DNS becomes unsafe before navigation", async () => {
  vi.mocked(normalizeAndValidateStartUrl)
    .mockResolvedValueOnce(url)
    .mockRejectedValue(new Error(secret));
  const req = request(url);
  mocks.page.goto.mockImplementation(async () => {
    await intercept(req);
    return origin();
  });
  await expect(render().page).rejects.toThrow(
    "Rendering navigation was blocked",
  );
  expect(req.continue).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
it.each(["response", "page"])(
  "rejects changed %s URL even if no request event was observed",
  async (source) => {
    if (source === "response")
      mocks.page.goto.mockResolvedValue(
        origin(200, "https://elsewhere.example/"),
      );
    else mocks.page.url.mockReturnValue("https://elsewhere.example/");
    await expect(render().page).rejects.toThrow(
      "Rendering navigation was blocked",
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);
it.each([
  "http://127.0.0.1/",
  "http://metadata.google.internal/",
  "https://name:password@example.com/",
  "file:///etc/passwd",
])("rejects unsafe initial target %s without billing", async (target) => {
  const run = render(undefined, target);
  await expect(run.page).rejects.toThrow("Invalid rendering target");
  expect(run.usage).toEqual({ cloudflareAttempts: 0, contextCredits: 0 });
  expect(mocks.launch).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
it("does not send a DNS-denied initial target to either provider", async () => {
  vi.mocked(normalizeAndValidateStartUrl).mockRejectedValue(new Error(secret));
  const run = render();
  await expect(run.page).rejects.toThrow("Invalid rendering target");
  expect(run.usage).toEqual({ cloudflareAttempts: 0, contextCredits: 0 });
  expect(mocks.launch).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("disconnects within the cleanup budget even when Browser.close never settles", async () => {
  vi.useFakeTimers();
  mocks.send.mockImplementation(() => new Promise(() => {}));
  const run = render();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await run.page).toEqual({ html, status: 200 });
  expect(mocks.browser.disconnect).toHaveBeenCalledTimes(1);
});
it("closes a session that arrives after the render deadline", async () => {
  vi.useFakeTimers();
  let finish: ((value: typeof mocks.browser) => void) | undefined;
  mocks.launch.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  vi.mocked(fetch).mockResolvedValue(context());
  const run = render();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await run.page).toEqual({ html, status: null });
  if (!finish) throw new Error("Launch not started");
  finish(mocks.browser);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.browser.newPage).not.toHaveBeenCalled();
  expect(mocks.browser.disconnect).toHaveBeenCalledTimes(1);
});
