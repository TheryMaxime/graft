import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  archiveBillingTeam,
  closeEligibleBillingPeriods,
  createBillingAdjustment,
  createBillingTeam,
  getBillingStatement,
  recordBillingCalls,
  recordGenerationSpend,
} from "../../src/modules/billing/index.js";
import {
  markRepositoriesRemoved,
  upsertRepositories,
} from "../../src/modules/installations/store.js";
import type { SpendCall } from "../../src/modules/intent/generate.js";
import { purgeInstallation } from "../../src/pilot/purge.js";
import { testConfig } from "../helpers/config.js";
import { testDb, truncateAll } from "../helpers/db.js";
import { addInstallation } from "../helpers/pilot-seed.js";

const db = testDb();
const INSTALLATION_ID = 1000001;
const REPOSITORY_ID = 2000001;
const TEAM_IDS = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
];
const NO_PRICE = () => ({ version: null, snapshot: null });

const call = (spentAt: string, costUsd: number | null): SpendCall => ({
  purpose: "writer",
  model: "test-provider/model",
  usage: { inputTokens: 5, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 },
  costUsd,
  spentAt,
});

async function record(calls: SpendCall[], recordedAt = new Date(calls[0]?.spentAt ?? 0)) {
  await recordBillingCalls(db, {
    calls,
    repositoryId: REPOSITORY_ID,
    repositoryName: "acme/api",
    changeId: null,
    recordedAt,
    price: NO_PRICE,
  });
}

async function attachTeams(count: number) {
  for (const [index, id] of TEAM_IDS.slice(0, count).entries()) {
    await db
      .insertInto("billing_teams")
      .values({ id, name: `Team ${index + 1}`, created_by: "operator" })
      .execute();
    await db
      .insertInto("billing_team_repositories")
      .values({ team_id: id, repository_id: REPOSITORY_ID, created_by: "operator" })
      .execute();
  }
}

const sum = (values: (string | null)[]) =>
  values.reduce((s, v) => s + Math.round(Number(v ?? 0) * 1e8), 0) / 1e8;

beforeEach(async () => {
  await truncateAll(db);
  await addInstallation(db, {
    id: INSTALLATION_ID,
    login: "acme",
    repos: [{ id: REPOSITORY_ID, name: "api" }],
  });
});

afterAll(async () => {
  await db.destroy();
});

describe("team chargeback ledger", () => {
  it("I-BILL-1 allocates at ledger precision: the shares sum to the call's cost exactly", async () => {
    await attachTeams(3);
    await record([call("2026-09-12T10:00:00Z", 0.145)]);
    const allocations = await db.selectFrom("billing_spend_allocations").selectAll().execute();
    expect(allocations).toHaveLength(3);
    expect(sum(allocations.map((a) => a.cost_usd))).toBe(0.145);
    expect(allocations.map((a) => a.cost_usd).sort()).toEqual([
      "0.04833333",
      "0.04833333",
      "0.04833334",
    ]);
    // Tokens split the same way, and always add up.
    expect(allocations.reduce((s, a) => s + Number(a.input_tokens), 0)).toBe(5);
    expect(allocations.reduce((s, a) => s + Number(a.cache_write_tokens), 0)).toBe(1);
  });

  it("I-BILL-2 sub-cent calls are not lost: the statement rounds once per line", async () => {
    await record(Array.from({ length: 10 }, () => call("2026-09-12T10:00:00Z", 0.002)));
    const [line] = (await getBillingStatement(db, "2026-09")).lines;
    expect(line).toMatchObject({ teamName: "Unattributed", calls: 10, costUsd: "0.02" });
    await closeEligibleBillingPeriods(db, new Date("2026-10-02T00:05:00Z"));
    const [closed] = (await getBillingStatement(db, "2026-09")).lines;
    expect(closed).toMatchObject({ calls: 10, costUsd: "0.02" });
  });

  it("I-BILL-3 the remainder does not always land on the same team", async () => {
    await attachTeams(3);
    // 1 token over 3 teams: exactly one team gets it per call.
    const one = {
      ...call("2026-09-12T10:00:00Z", 0),
      usage: { ...call("", 0).usage, inputTokens: 1 },
    };
    await record(Array.from({ length: 30 }, () => one));
    const rows = await db
      .selectFrom("billing_spend_allocations")
      .select(["team_id", "input_tokens"])
      .where("input_tokens", ">", 0)
      .execute();
    expect(rows).toHaveLength(30);
    expect(new Set(rows.map((r) => r.team_id)).size).toBeGreaterThan(1);
  });

  it("I-BILL-4 a month with unpriced calls closes anyway; the calls are flagged with no cost", async () => {
    await record([call("2026-09-12T10:00:00Z", null), call("2026-09-12T11:00:00Z", 0.5)]);
    const result = await closeEligibleBillingPeriods(db, new Date("2026-10-02T00:05:00Z"));
    expect(result).toEqual({
      closed: ["2026-09"],
      withUnpriced: [{ month: "2026-09", unpricedCalls: 1 }],
    });
    const statement = await getBillingStatement(db, "2026-09");
    expect(statement.closedAt).not.toBeNull();
    expect(statement.lines[0]).toMatchObject({ calls: 2, unpricedCalls: 1, costUsd: "0.50" });
  });

  it("I-BILL-5 a zero-token call costs zero, not unpriced", async () => {
    await record([
      {
        ...call("2026-09-12T10:00:00Z", 0),
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
    expect((await getBillingStatement(db, "2026-09")).lines[0]).toMatchObject({
      calls: 1,
      unpricedCalls: 0,
      costUsd: "0.00",
    });
  });

  it("I-BILL-6 live statement ids stay unique when a team is renamed mid-month", async () => {
    await attachTeams(3);
    await record([call("2026-09-12T10:00:00Z", 0.05)]);
    await db
      .updateTable("billing_teams")
      .set({ name: "Renamed team" })
      .where("id", "=", TEAM_IDS[0] ?? "")
      .execute();
    await record([call("2026-09-13T10:00:00Z", 0.05)]);
    const statement = await getBillingStatement(db, "2026-09");
    expect(statement.lines).toHaveLength(4);
    expect(new Set(statement.lines.map((line) => line.id)).size).toBe(4);
  });

  it("I-BILL-7 an allocation is frozen: removing a team later does not move past spend", async () => {
    await attachTeams(3);
    await record([call("2026-09-12T10:00:00Z", 0.06)]);
    await db
      .deleteFrom("billing_team_repositories")
      .where("team_id", "=", TEAM_IDS[0] ?? "")
      .execute();
    const statement = await getBillingStatement(db, "2026-09");
    expect(statement.lines.map((line) => line.teamId).sort()).toEqual([...TEAM_IDS].sort());
    expect(statement.lines.map((line) => line.costUsd)).toEqual(["0.02", "0.02", "0.02"]);
  });

  it("I-BILL-8 a closed month is immutable: late usage and corrections go to a later month", async () => {
    await attachTeams(1);
    await record([call("2026-09-12T10:00:00Z", 0.05)]);
    expect(
      (await closeEligibleBillingPeriods(db, new Date("2026-10-02T00:05:00Z"))).closed,
    ).toEqual(["2026-09"]);
    const original = await getBillingStatement(db, "2026-09");

    await record([call("2026-09-20T10:00:00Z", 0.03)], new Date("2026-10-02T00:06:00Z"));
    expect(await getBillingStatement(db, "2026-09")).toEqual(original);
    const usageLine = original.lines.find((line) => line.lineType === "usage");
    const correction = await createBillingAdjustment(db, {
      sourcePeriod: "2026-09",
      sourceLineId: usageLine?.id ?? "",
      amountUsd: "-1.25",
      reason: "Provider reconciliation",
      actor: "operator",
      now: new Date("2026-10-02T00:07:00Z"),
      operationId: randomUUID(),
    });
    expect(correction.period).toBe("2026-10");
    const later = await getBillingStatement(db, "2026-10");
    expect(
      later.lines.find((line) => line.description === "Provider reconciliation"),
    ).toMatchObject({
      calls: 0,
      costUsd: "-1.25",
      sourcePeriod: "2026-09-01",
      sourceLineId: usageLine?.id,
    });
    const late = later.lines.find((line) => line.sourceCallId !== null);
    expect(late).toMatchObject({ calls: 1, costUsd: "0.03" });

    await closeEligibleBillingPeriods(db, new Date("2026-11-02T00:05:00Z"));
    const closedLater = await getBillingStatement(db, "2026-10");
    expect(closedLater.closedAt).not.toBeNull();
    expect(closedLater.lines).toHaveLength(2);
  });

  it("I-BILL-9 a correction skips months already closed", async () => {
    await record([call("2026-09-12T10:00:00Z", 0.05)]);
    await closeEligibleBillingPeriods(db, new Date("2026-10-02T00:05:00Z"));
    const source = (await getBillingStatement(db, "2026-09")).lines[0];
    await db
      .insertInto("billing_periods")
      .values({ period_start: "2026-10-01", closed_at: new Date(), closed_by: "test" })
      .execute();
    const result = await createBillingAdjustment(db, {
      sourcePeriod: "2026-09",
      sourceLineId: source?.id ?? "",
      amountUsd: "1.00",
      reason: "After close",
      actor: "operator",
      now: new Date("2026-10-03T00:00:00Z"),
      operationId: randomUUID(),
    });
    expect(result.period).toBe("2026-11");
  });

  it("I-BILL-10 the same operation id adds a correction once", async () => {
    await record([call("2026-09-12T10:00:00Z", 0.05)]);
    await closeEligibleBillingPeriods(db, new Date("2026-10-02T00:05:00Z"));
    const source = (await getBillingStatement(db, "2026-09")).lines[0];
    const input = {
      sourcePeriod: "2026-09",
      sourceLineId: source?.id ?? "",
      amountUsd: "1.00",
      reason: "One correction",
      actor: "operator",
      now: new Date("2026-10-03T00:00:00Z"),
      operationId: randomUUID(),
    };
    expect(await createBillingAdjustment(db, input)).toEqual({ period: "2026-10" });
    expect(await createBillingAdjustment(db, input)).toEqual({ period: "2026-10" });
    expect(await db.selectFrom("billing_adjustments").selectAll().execute()).toHaveLength(1);
  });

  it("I-BILL-11 removing and re-adding a repository clears its memberships, not its history", async () => {
    await attachTeams(3);
    await record([call("2026-09-12T10:00:00Z", 0.05)]);
    await markRepositoriesRemoved(db, INSTALLATION_ID, [REPOSITORY_ID], new Date("2026-10-01"));
    await upsertRepositories(
      db,
      INSTALLATION_ID,
      [{ id: REPOSITORY_ID, fullName: "acme/api", private: true }],
      new Date("2026-10-02"),
    );
    expect(await db.selectFrom("billing_team_repositories").selectAll().execute()).toEqual([]);
    expect((await getBillingStatement(db, "2026-09")).lines).toHaveLength(3);
  });

  it("I-BILL-12 pilot purge deletes the installation's billing rows; teams and closed months stay", async () => {
    await attachTeams(3);
    await record([call("2026-09-12T10:00:00Z", 0.05)]);
    await closeEligibleBillingPeriods(db, new Date("2026-10-02T00:05:00Z"));
    await db
      .updateTable("installations")
      .set({ deleted_at: new Date("2026-10-01T00:00:00Z") })
      .where("id", "=", INSTALLATION_ID)
      .execute();
    const result = await purgeInstallation(db, {
      installationId: INSTALLATION_ID,
      schema: "pgboss",
      now: new Date("2026-10-02T00:10:00Z"),
      dryRun: false,
    });
    expect(result.counts).toMatchObject({
      billing_team_repositories: 3,
      billing_spend_calls: 1,
      billing_spend_allocations: 3,
      billing_statement_lines: 3,
      billing_adjustments: 0,
    });
    for (const table of [
      "billing_team_repositories",
      "billing_spend_calls",
      "billing_spend_allocations",
      "billing_statement_lines",
    ] as const) {
      expect(await db.selectFrom(table).selectAll().execute(), table).toEqual([]);
    }
    expect(await db.selectFrom("billing_teams").selectAll().execute()).toHaveLength(3);
    expect(await db.selectFrom("billing_periods").selectAll().execute()).toHaveLength(1);
  });

  it("I-BILL-13 an archived team's name can be reused", async () => {
    const now = new Date("2026-09-01T00:00:00Z");
    const first = await createBillingTeam(db, { name: "Platform", actor: "operator", now });
    await expect(
      createBillingTeam(db, { name: "platform", actor: "operator", now }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await archiveBillingTeam(db, { id: first.id, now });
    const second = await createBillingTeam(db, { name: "Platform", actor: "operator", now });
    expect(second.id).not.toBe(first.id);
  });
});

describe("recording a generation's spend", () => {
  const ctx = (billing: boolean, overrides: Record<string, unknown> = {}) => {
    const warnings: unknown[] = [];
    return {
      warnings,
      ctx: {
        config: { ...testConfig(), billing },
        db,
        llm: { complete: async () => ({}) as never },
        log: { warn: (o: unknown) => warnings.push(o) } as never,
        clock: { now: () => new Date("2026-09-12T10:00:00Z") },
        ...overrides,
      } as Parameters<typeof recordGenerationSpend>[0],
    };
  };
  const input = {
    calls: [{ ...call("2026-09-12T10:00:00Z", 0.003), model: "claude-sonnet-5-5" }],
    repositoryId: REPOSITORY_ID,
    repositoryName: "acme/api",
    changeId: randomUUID(),
  };

  it("I-BILL-14 off by default: nothing is written", async () => {
    expect(testConfig().billing).toBe(false);
    await recordGenerationSpend(ctx(false).ctx, input);
    expect(await db.selectFrom("billing_spend_calls").selectAll().execute()).toEqual([]);
  });

  it("I-BILL-15 on: each call is written with the price it was estimated with", async () => {
    await recordGenerationSpend(ctx(true).ctx, input);
    const [row] = await db.selectFrom("billing_spend_calls").selectAll().execute();
    expect(row).toMatchObject({ model: "claude-sonnet-5-5", cost_usd: "0.00300000" });
    expect(row?.price_version).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(row?.price_snapshot).toMatchObject({ input: expect.any(Number) });
  });

  it("I-BILL-16 a ledger failure is logged and swallowed, never thrown", async () => {
    const failing = ctx(true, {
      llm: {
        complete: async () => ({}) as never,
        priceOf: () => {
          throw new Error("price table unavailable");
        },
      },
    });
    await expect(recordGenerationSpend(failing.ctx, input)).resolves.toBeUndefined();
    expect(failing.warnings).toHaveLength(1);
    expect(await db.selectFrom("billing_spend_calls").selectAll().execute()).toEqual([]);
  });
});
