import { NonRetryableError } from "cloudflare:workflows";
import type { CrawlThrottleState } from "@/server/lib/audit/crawl-throttle";
import type { RenderUsage } from "@/shared/audit-rendering";

export type CrawlChunkResult = {
  attemptedInChunk: number;
  attempted: number;
  pending: number;
  endWindow: number;
  rateLimited?: boolean;
  throttleState?: CrawlThrottleState;
  resumeAt?: number;
  renderUsage?: RenderUsage;
  browserBlocked?: boolean;
};

// Covers the existing direct fetch + both renderer budgets; stays below the
// five-minute chunk limit even when admission blocks near its 90s soft deadline.
const BLOCKED_DRAIN_MS = 120_000;

export async function drain(
  started: Promise<unknown>[],
  usage: RenderUsage,
  counters: Pick<CrawlChunkResult, "attempted" | "pending" | "endWindow"> & {
    isRetry: boolean;
  },
): Promise<CrawlChunkResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drained = await Promise.race([
      Promise.allSettled(started).then((outcomes) =>
        outcomes.every((outcome) => outcome.status === "fulfilled"),
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), BLOCKED_DRAIN_MS);
      }),
    ]);
    const { isRetry, ...totals } = counters;
    // A retried callback may have dispatched before losing its checkpoint.
    // Snapshot before returning the checkpoint. Late work must not mutate it.
    return {
      ...totals,
      attemptedInChunk: 0,
      browserBlocked: true,
      renderUsage: {
        ...usage,
        ...(drained && !isRetry ? {} : { unresolved: true }),
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Apply only the durable result, never mutable counters from a callback attempt. */
export function applyUsage(result: CrawlChunkResult, usage: RenderUsage) {
  usage.cloudflareAttempts += result.renderUsage?.cloudflareAttempts ?? 0;
  usage.contextCredits += result.renderUsage?.contextCredits ?? 0;
  if (result.renderUsage?.unresolved) usage.unresolved = true;
  if (result.browserBlocked)
    throw new NonRetryableError("Browser acquisition requires reconciliation");
}
