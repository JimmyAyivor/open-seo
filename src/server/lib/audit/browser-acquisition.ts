// Separate from the navigation timeout, which also determines billing estimates.
export const BROWSER_ACQUISITION_TIMEOUT_MS = 10_000;
export const BROWSER_ACQUISITION_INTERVAL_MS = 20_000;
export const BROWSER_KEEP_ALIVE_MS = 60_000;

export type BrowserAcquisitionResult =
  | { kind: "response"; status: number; body: string }
  | { kind: "deferred"; resumeAt: number }
  | { kind: "blocked" }
  | { kind: "failed"; httpStatus?: number };

/** Admission did not dispatch a provider request; defer without billing/retrying. */
export class BrowserAcquisitionDeferredError extends Error {
  constructor(readonly resumeAt: number) {
    super("Browser acquisition deferred");
  }
}

/** A prior dispatch is ambiguous. Do not silently release or reuse its slot. */
export class BrowserAcquisitionBlockedError extends Error {
  constructor() {
    super("Browser acquisition requires reconciliation");
  }
}
