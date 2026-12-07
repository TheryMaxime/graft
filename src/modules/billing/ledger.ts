import { createHash, randomUUID } from "node:crypto";
import { sql, type Transaction } from "kysely";
import type { Db } from "../../db/client.js";
import type { Database } from "../../db/schema.js";
import type { Price } from "../../llm/pricing.js";
import type { SpendCall } from "../intent/generate.js";

type Executor = Db | Transaction<Database>;
export type BillingTeamSnapshot = { id: string; name: string };

/** The price entry a call was estimated with, kept for audit; null when the model is unpriced. */
export interface PriceInfo {
  version: string | null;
  snapshot: Price | null;
}

export const UNATTRIBUTED = "Unattributed";

/** Ledger precision: costs are stored to 1e-8 USD and only rounded to cents on a statement. */
const UNITS_PER_USD = 100_000_000;

export async function billingTeamSnapshot(
  ex: Executor,
  repositoryId: number,
): Promise<BillingTeamSnapshot[]> {
  const rows = await ex
    .selectFrom("billing_team_repositories as tr")
    .innerJoin("billing_teams as bt", "bt.id", "tr.team_id")
    .select(["bt.id", "bt.name"])
    .where("tr.repository_id", "=", repositoryId)
    .where("bt.archived_at", "is", null)
    .orderBy("bt.id")
    .execute();
  return rows.map(({ id, name }) => ({ id, name }));
}

/**
 * Share `index` of `total` split `count` ways. The remainder goes to `count` consecutive shares
 * starting at `offset`, so it is spread across teams from call to call instead of always landing
 * on the same team, and the shares always sum to `total`.
 */
export function splitShare(total: number, count: number, index: number, offset: number): number {
  const rank = (index - offset + count) % count;
  return Math.floor(total / count) + (rank < total % count ? 1 : 0);
}

/** A stable offset in [0, count) derived from the call id. */
export function remainderOffset(callId: string, count: number): number {
  return createHash("sha256").update(callId).digest().readUInt32BE(0) % count;
}

export function monthId(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function monthStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function nextMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

/**
 * Writers (recording a call, adding an adjustment) take the month's lock shared, so they never
 * wait on each other; closing a month takes it exclusive, so no write lands in a month while it
 * is being closed.
 */
export async function lockMonthShared(ex: Transaction<Database>, month: string): Promise<void> {
  await sql`select pg_advisory_xact_lock_shared(hashtext('graft-billing'), hashtext(${month}))`.execute(
    ex,
  );
}

export async function lockMonthExclusive(ex: Transaction<Database>, month: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext('graft-billing'), hashtext(${month}))`.execute(
    ex,
  );
}

export async function isMonthClosed(ex: Executor, month: string): Promise<boolean> {
  const row = await ex
    .selectFrom("billing_periods")
    .select("period_start")
    .where("period_start", "=", `${month}-01`)
    .executeTakeFirst();
  return row !== undefined;
}

/** The first month from `start` on that is still open, holding its shared lock. */
export async function firstOpenMonth(ex: Transaction<Database>, start: Date): Promise<string> {
  let target = start;
  for (let i = 0; i < 120; i++) {
    const month = monthId(target);
    await lockMonthShared(ex, month);
    if (!(await isMonthClosed(ex, month))) return month;
    target = nextMonth(target);
  }
  throw new Error("no open billing month in the next ten years");
}

/**
 * Record one generation's model calls in the chargeback ledger, in one transaction. Each call is
 * split equally across the repository's billing teams as they are now (or the unattributed
 * account), and the split never changes afterwards. A call whose month is already closed also
 * becomes an adjustment in the next open month, so a closed statement is never rewritten.
 */
export async function recordBillingCalls(
  db: Db,
  o: {
    calls: readonly SpendCall[];
    repositoryId: number;
    repositoryName: string;
    changeId: string | null;
    recordedAt: Date;
    price: (model: string) => PriceInfo;
  },
): Promise<number> {
  if (!o.calls.length) return 0;
  return db.transaction().execute(async (tx) => {
    const snapshot = await billingTeamSnapshot(tx, o.repositoryId);
    const teams: { id: string | null; name: string }[] = snapshot.length
      ? snapshot
      : [{ id: null, name: UNATTRIBUTED }];
    for (const call of o.calls) {
      const spentAt = new Date(call.spentAt);
      const month = monthId(spentAt);
      await lockMonthShared(tx, month);
      const closed = await isMonthClosed(tx, month);
      const id = randomUUID();
      const price = o.price(call.model);
      const totalUnits = call.costUsd === null ? null : Math.round(call.costUsd * UNITS_PER_USD);
      await tx
        .insertInto("billing_spend_calls")
        .values({
          id,
          repository_id: o.repositoryId,
          repository_name: o.repositoryName,
          change_id: o.changeId,
          model: call.model,
          input_tokens: call.usage.inputTokens,
          output_tokens: call.usage.outputTokens,
          cache_read_tokens: call.usage.cacheReadTokens,
          cache_write_tokens: call.usage.cacheWriteTokens,
          cost_usd: totalUnits === null ? null : (totalUnits / UNITS_PER_USD).toFixed(8),
          price_version: price.version,
          price_snapshot: price.snapshot ? JSON.stringify(price.snapshot) : null,
          spent_at: spentAt,
        })
        .execute();
      const offset = remainderOffset(id, teams.length);
      const share = (total: number, index: number) =>
        splitShare(total, teams.length, index, offset);
      const allocations = teams.map((team, index) => ({
        spend_call_id: id,
        team_id: team.id,
        team_name: team.name,
        input_tokens: share(call.usage.inputTokens, index),
        output_tokens: share(call.usage.outputTokens, index),
        cache_read_tokens: share(call.usage.cacheReadTokens, index),
        cache_write_tokens: share(call.usage.cacheWriteTokens, index),
        cost_usd:
          totalUnits === null ? null : (share(totalUnits, index) / UNITS_PER_USD).toFixed(8),
      }));
      await tx.insertInto("billing_spend_allocations").values(allocations).execute();
      if (!closed) continue;
      const target = await firstOpenMonth(tx, nextMonth(monthStart(spentAt)));
      await tx
        .insertInto("billing_adjustments")
        .values(
          allocations.map((a) => ({
            period_start: `${target}-01`,
            team_id: a.team_id,
            team_name: a.team_name,
            repository_id: o.repositoryId,
            repository_name: o.repositoryName,
            model: call.model,
            input_tokens: a.input_tokens,
            output_tokens: a.output_tokens,
            cache_read_tokens: a.cache_read_tokens,
            cache_write_tokens: a.cache_write_tokens,
            cost_usd: a.cost_usd,
            source_call_id: id,
            reason: `Late-recorded model call from ${month}.`,
            created_by: "system",
            created_at: o.recordedAt,
          })),
        )
        .execute();
    }
    return o.calls.length;
  });
}
