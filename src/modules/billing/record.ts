import { createHash } from "node:crypto";
import type { JobContext } from "../../core/context.js";
import { type Price, priceFor } from "../../llm/pricing.js";
import type { LlmClient } from "../../llm/types.js";
import { sanitizeError } from "../../queue/errors.js";
import type { SpendCall } from "../intent/generate.js";
import { type PriceInfo, recordBillingCalls } from "./ledger.js";

/** The price a call was estimated with, and a short stable version of it for audit. */
export function billingPriceInfo(
  llm: Pick<LlmClient, "priceOf" | "costOf">,
  model: string,
): PriceInfo {
  // A client with its own `costOf` prices through `priceOf`; without either, `cost()` uses the
  // built-in Claude table, so the snapshot does too.
  const snapshot: Price | null = llm.priceOf
    ? llm.priceOf(model)
    : llm.costOf
      ? null
      : priceFor(model);
  if (!snapshot) return { version: null, snapshot: null };
  const digest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex").slice(0, 16);
  return { version: `sha256:${digest}`, snapshot };
}

/**
 * Write one generation's model calls to the chargeback ledger when GRAFT_BILLING is on. A failure
 * is logged and swallowed: the calls were already paid for, and the card must not fail (or be
 * generated, and paid for, again) because of the ledger.
 */
export async function recordGenerationSpend(
  ctx: Pick<JobContext, "config" | "db" | "llm" | "log" | "clock">,
  o: {
    calls: readonly SpendCall[] | undefined;
    repositoryId: number;
    repositoryName: string;
    changeId: string;
  },
): Promise<void> {
  if (!ctx.config.billing || !o.calls?.length) return;
  try {
    await recordBillingCalls(ctx.db, {
      calls: o.calls,
      repositoryId: o.repositoryId,
      repositoryName: o.repositoryName,
      changeId: o.changeId,
      recordedAt: ctx.clock.now(),
      price: (model) => billingPriceInfo(ctx.llm, model),
    });
  } catch (err) {
    ctx.log.warn(
      { err: sanitizeError(err), repositoryId: o.repositoryId, calls: o.calls.length },
      "billing ledger write failed; the card goes on without it",
    );
  }
}
