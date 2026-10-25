import { expect, it, vi } from "vitest";
import { drain } from "./drainBlockedCrawl";
vi.mock("cloudflare:workflows", () => ({
  NonRetryableError: class extends Error {},
}));

it("keeps usage unresolved when a blocked retry cannot recover the previous callback's usage", async () => {
  const result = await drain(
    [],
    { cloudflareAttempts: 0, contextCredits: 0 },
    {
      attempted: 0,
      pending: 1,
      endWindow: 1,
      isRetry: true,
    },
  );
  expect(result.renderUsage).toEqual({
    cloudflareAttempts: 0,
    contextCredits: 0,
    unresolved: true,
  });
});
