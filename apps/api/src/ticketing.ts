/**
 * OTA-056 (#57): ticket issuance mode + fake ticketing provider
 * (fail closed, staff-assisted — see docs/ticketing.md).
 *
 * There is still no agency/BGT ticketing right, no sandbox and no PO
 * decision on automatic vs staffed issuance (OTA-045/051), so the
 * only provider that may exist is a fake one for development/tests,
 * driven by support staff (assignee-or-lead). It is OFF by default:
 * the ticketing endpoints answer 404 exactly like unknown routes
 * unless operations explicitly set TICKETING_MODE=fake, and fake
 * mode in production fails fast at startup (same pattern as the
 * fake payment gateway, OTA-053). Enabling it does NOT touch the
 * OTA-045 capability guard or SystemConfig.featureFlags.ticketing.
 *
 * Provider contract (what a real agency/BGT adapter must honour):
 * - issue() is idempotent by attemptId: repeating the same attempt
 *   reference returns the original outcome, never a second issuance.
 * - A timeout is NOT a failure: issue() throws and the caller marks
 *   the attempt UNKNOWN. Nobody may guess whether tickets exist.
 * - reconcile() answers by attempt reference and is read-only. It
 *   may answer NOT_ISSUED only when that is definitive (the attempt
 *   was never issued and is not in flight); anything else is
 *   UNKNOWN, which keeps blocking a fresh initiation.
 */
import { createHash } from "node:crypto";

export type TicketingMode = "disabled" | "fake";

/** Resolve the mode (injected for tests, else env); refuse fake in
 *  production so a demo setting can never issue real-looking tickets
 *  from a production deployment. Throws — createApp lets it
 *  propagate so the process never starts serving. */
export function resolveTicketingMode(
  injected?: TicketingMode,
  env: NodeJS.ProcessEnv = process.env,
): TicketingMode {
  const mode: TicketingMode =
    injected ?? (env.TICKETING_MODE === "fake" ? "fake" : "disabled");
  if (mode === "fake" && env.NODE_ENV === "production") {
    throw new Error(
      "TICKETING_MODE=fake is refused when NODE_ENV=production " +
        "(the fake ticketing provider is for development/tests only; " +
        "no real ticketing right exists, see OTA-045/OTA-056)",
    );
  }
  return mode;
}

/** One document as the provider returns it. documentNumber is the
 *  full reference — the store hashes it and keeps only the last 4;
 *  it is never logged, audited or returned by the API. */
export interface ProviderTicketDocument {
  passengerIndex: number;
  direction: "outbound" | "return";
  documentNumber: string;
  status: "ISSUED";
}

export interface TicketingProviderInput {
  /** Our ticketing_attempts id — the provider idempotency reference. */
  attemptId: string;
  orderId: string;
  paymentTransactionId: string;
  passengerCount: number;
  directions: ("outbound" | "return")[];
}

export type TicketingIssueResult =
  | { outcome: "ISSUED"; documents: ProviderTicketDocument[] }
  /** Definitive refusal: nothing was issued for this attempt. */
  | { outcome: "REJECTED"; reason: string };

export type TicketingReconcileResult =
  | { outcome: "ISSUED"; documents: ProviderTicketDocument[] }
  /** Definitive: this attempt was never issued and is not in flight,
   *  so a fresh initiation (new attempt) cannot double-issue. */
  | { outcome: "NOT_ISSUED" }
  /** Cannot prove either way yet — keep blocking initiation. */
  | { outcome: "UNKNOWN" };

export interface TicketingProvider {
  issue(input: TicketingProviderInput): Promise<TicketingIssueResult>;
  reconcile(input: TicketingProviderInput): Promise<TicketingReconcileResult>;
}

/** Thrown by the fake provider to simulate a lost/timed-out response:
 *  the issuance may or may not have happened provider-side. */
export class TicketingProviderTimeoutError extends Error {
  constructor() {
    super("ticketing provider timed out (outcome unknown)");
    this.name = "TicketingProviderTimeoutError";
  }
}

/**
 * Fake scenarios for tests (never client-selectable):
 * - success: issue returns the full document set.
 * - timeout-issued: documents exist provider-side, response lost.
 * - timeout-not-issued: nothing issued, response lost; reconcile
 *   then proves NOT_ISSUED and frees a retry.
 * - rejected: definitive refusal, nothing issued.
 * - incomplete: first issue response omits one document (the full
 *   set exists provider-side); reconcile returns the full set, so
 *   verification must fail first and pass only after reconcile.
 */
export type FakeTicketingScenario =
  | "success" | "timeout-issued" | "timeout-not-issued"
  | "rejected" | "incomplete";

interface FakeAttemptState {
  state: "ISSUED" | "NOT_ISSUED" | "REJECTED";
  documents: ProviderTicketDocument[];
}

/** Deterministic fake document number (13 digits) from the attempt
 *  reference — stable across issue/reconcile, never a real ticket. */
function fakeDocumentNumber(
  attemptId: string, direction: string, passengerIndex: number,
): string {
  const digest = createHash("sha256")
    .update(`fake-ticket:${attemptId}:${direction}:${passengerIndex}`)
    .digest("hex");
  let digits = "";
  for (const ch of digest) {
    digits += String(parseInt(ch, 16) % 10);
    if (digits.length === 13) break;
  }
  return digits;
}

export class FakeTicketingProvider implements TicketingProvider {
  /** Call counters so tests can prove single-initiator / no re-issue. */
  issueCalls = 0;
  reconcileCalls = 0;
  private attempts = new Map<string, FakeAttemptState>();

  constructor(
    /** Mutable so tests can flip a provider from timeout/rejected
     *  to success for the safe-retry attempt. */
    public scenario: FakeTicketingScenario = "success",
  ) {}

  private fullDocuments(input: TicketingProviderInput): ProviderTicketDocument[] {
    const documents: ProviderTicketDocument[] = [];
    for (const direction of input.directions) {
      for (let i = 0; i < input.passengerCount; i++) {
        documents.push({
          passengerIndex: i,
          direction,
          documentNumber: fakeDocumentNumber(input.attemptId, direction, i),
          status: "ISSUED",
        });
      }
    }
    return documents;
  }

  async issue(input: TicketingProviderInput): Promise<TicketingIssueResult> {
    this.issueCalls++;
    // Provider-side idempotency by attempt reference: a repeat call
    // returns the original outcome instead of issuing again. (The
    // API claim should already prevent this; defence in depth.)
    const existing = this.attempts.get(input.attemptId);
    if (existing) {
      if (existing.state === "ISSUED") {
        return { outcome: "ISSUED", documents: existing.documents };
      }
      if (existing.state === "REJECTED") {
        return { outcome: "REJECTED", reason: "FAKE_REJECTED" };
      }
      // NOT_ISSUED was only ever recorded together with a lost
      // response; a repeat issue for the same attempt must not
      // silently turn into a real issuance — reconcile decides.
      throw new TicketingProviderTimeoutError();
    }
    switch (this.scenario) {
      case "success": {
        const documents = this.fullDocuments(input);
        this.attempts.set(input.attemptId, { state: "ISSUED", documents });
        return { outcome: "ISSUED", documents };
      }
      case "incomplete": {
        const documents = this.fullDocuments(input);
        this.attempts.set(input.attemptId, { state: "ISSUED", documents });
        // Response truncated: one document missing. Verification in
        // the store must refuse to mark the order TICKETED.
        return { outcome: "ISSUED", documents: documents.slice(0, -1) };
      }
      case "timeout-issued": {
        const documents = this.fullDocuments(input);
        this.attempts.set(input.attemptId, { state: "ISSUED", documents });
        throw new TicketingProviderTimeoutError();
      }
      case "timeout-not-issued": {
        this.attempts.set(input.attemptId, { state: "NOT_ISSUED", documents: [] });
        throw new TicketingProviderTimeoutError();
      }
      case "rejected": {
        this.attempts.set(input.attemptId, { state: "REJECTED", documents: [] });
        return { outcome: "REJECTED", reason: "FAKE_REJECTED" };
      }
    }
  }

  async reconcile(input: TicketingProviderInput): Promise<TicketingReconcileResult> {
    this.reconcileCalls++;
    const existing = this.attempts.get(input.attemptId);
    // No record (never called, in flight elsewhere, or provider
    // state lost): cannot prove NOT_ISSUED, so UNKNOWN — a fresh
    // initiation stays blocked until a human/provider resolves it.
    if (!existing) return { outcome: "UNKNOWN" };
    if (existing.state === "ISSUED") {
      return { outcome: "ISSUED", documents: existing.documents };
    }
    return { outcome: "NOT_ISSUED" };
  }
}
