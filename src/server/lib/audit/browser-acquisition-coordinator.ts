import { z } from "zod";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import { readTextUpTo } from "./html-response";
import {
  BROWSER_ACQUISITION_INTERVAL_MS,
  BROWSER_ACQUISITION_TIMEOUT_MS,
  BROWSER_KEEP_ALIVE_MS,
  type BrowserAcquisitionResult,
} from "./browser-acquisition";

export const BROWSER_ADMISSION_KEY = "browser-acquisition";
type BrowserAdmissionState =
  | { pending: true; deadline: number }
  | { pending: false; nextAt: number };

/** Dispatch stays at the durable reservation owner, never behind a remote permit. */
export async function acquireCoordinatedBrowser(
  storage: DurableObjectStorage,
  browser: BrowserWorker | undefined,
  hostname: string,
  deadline: number,
): Promise<BrowserAcquisitionResult> {
  if (
    !z
      .string()
      .min(1)
      .max(253)
      .regex(/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i)
      .safeParse(hostname).success ||
    !z.number().finite().int().safeParse(deadline).success
  )
    return { kind: "blocked" };
  const now = Date.now();
  deadline = Math.min(deadline, now + BROWSER_ACQUISITION_TIMEOUT_MS);
  if (deadline <= now) return { kind: "blocked" };
  const admission = await storage.transaction(async (tx) => {
    const state = await tx.get<BrowserAdmissionState>(BROWSER_ADMISSION_KEY);
    const at = Date.now();
    if (state?.pending) {
      return state.deadline > at
        ? {
            kind: "deferred" as const,
            resumeAt: state.deadline + BROWSER_ACQUISITION_INTERVAL_MS,
          }
        : { kind: "blocked" as const };
    }
    if (state && state.nextAt > at)
      return { kind: "deferred" as const, resumeAt: state.nextAt };
    // Persist BEFORE dispatch. Eviction, timeout or an ambiguous fetch leaves
    // this marker intact, stopping later acquisitions until reconciled.
    await tx.put<BrowserAdmissionState>(BROWSER_ADMISSION_KEY, {
      pending: true,
      deadline,
    });
    return { kind: "reserved" as const };
  });
  if (admission.kind !== "reserved") return admission;
  await storage.deleteAlarm();
  // The caller may have timed out while the durable reservation was pending.
  // Dispatch lives HERE, not behind a transferable permit in another isolate.
  if (Date.now() >= deadline || !browser) return { kind: "blocked" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  let httpStatus: number | undefined;
  try {
    const acquired = await Promise.race([
      (async () => {
        const response = await browser.fetch(
          `https://fake.host/v1/devtools/browser?keep_alive=${BROWSER_KEEP_ALIVE_MS}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              guardrails: {
                allowedDomains: [hostname],
                allowedDomainSets: ["common-cdns"],
              },
            }),
            signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
          },
        );
        httpStatus = response.status;
        if (!response.ok) {
          // HTTP status is definitive. Cancellation must not delay reporting it.
          void response.body?.cancel().catch(() => {});
          return {
            kind: "response" as const,
            status: response.status,
            body: "",
          };
        }
        const body = await readTextUpTo(response, 16_384);
        return { kind: "response" as const, status: response.status, body };
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => {
            expired = true;
            reject(new Error("Browser acquisition timed out"));
          },
          Math.max(1, deadline - Date.now()),
        );
      }),
    ]);
    if (expired) return { kind: "failed", httpStatus };
    if (acquired.status >= 200 && acquired.status < 300) {
      try {
        z.object({ sessionId: z.string().min(1) }).parse(
          JSON.parse(acquired.body),
        );
      } catch {
        // Let the renderer classify invalid_response, but retain the pending
        // reservation: the provider may have created an unidentified session.
        return acquired;
      }
    }
    // Spacing from completion is conservative even when dispatch was delayed.
    // This includes refused requests; there is no automatic provider retry.
    await storage.put<BrowserAdmissionState>(BROWSER_ADMISSION_KEY, {
      pending: false,
      nextAt: Date.now() + BROWSER_ACQUISITION_INTERVAL_MS,
    });
    return acquired;
  } catch {
    return { kind: "failed", httpStatus };
  } finally {
    clearTimeout(timer);
  }
}
