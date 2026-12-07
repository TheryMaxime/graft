/**
 * Team chargeback end to end, in one scenario on dummy data: the console API (signed, as the
 * console calls it), the real intent job with the fake model, the month-close job, corrections,
 * a late call, the off switch and offboarding. Each step builds on the one before.
 */
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../src/http/server.js";
import type { LlmClient } from "../../src/llm/types.js";
import { billingCloseJob, recordBillingCalls } from "../../src/modules/billing/index.js";
import { generateIntent } from "../../src/modules/intent/job.js";
import { purgeInstallation } from "../../src/pilot/purge.js";
import { createTestApp, fakeGitHubFactory, jobContext, type TestApp } from "../helpers/app.js";
import { FIXED_NOW, testConfig } from "../helpers/config.js";
import { truncateAll } from "../helpers/db.js";
import { createFakeGitHubApi, type FakeGitHubApi } from "../helpers/fake-github-api.js";
import {
  commitMessage,
  HEAD_SHA,
  INSTALLATION_ID,
  makeCommit,
  OWNER,
  PR_NUMBER,
  REPO,
  REPO_ID,
} from "../helpers/github-builders.js";
import { GENERATE_DATA, loadIntentScenario, scenarioLlm } from "../helpers/intent-scenario.js";
import { seedWorld } from "../helpers/seed.js";

const SECRET = "console-billing-e2e-secret-".repeat(2);
const MAYA = { login: "maya", id: 7 }; // billing admin and repository admin
const DEV = { login: "dev", id: 8 }; // signed-in console user, write access only
const CONFIG = {
  GRAFT_CONSOLE_SECRET: SECRET,
  GRAFT_BILLING: "on",
  GRAFT_BILLING_ADMINS: "maya",
};

let t: TestApp;
let app: Awaited<ReturnType<typeof buildServer>>;
let api: FakeGitHubApi;
let current: LlmClient;
const llm: LlmClient = { complete: (r) => current.complete(r) };

function consoleCall(action: string, body: object) {
  const path = `/internal/console/${action}`;
  const timestamp = String(FIXED_NOW.getTime());
  const payload = JSON.stringify(body);
  const signature = createHmac("sha256", SECRET)
    .update(`${timestamp}\nPOST\n${path}\n${payload}`)
    .digest("hex");
  return app.inject({
    method: "POST",
    url: path,
    payload,
    headers: {
      "content-type": "application/json",
      "x-graft-console-time": timestamp,
      "x-graft-console-signature": signature,
    },
  });
}

const month = (d: Date) => d.toISOString().slice(0, 7);
const nextMonthStart = (m: string) => {
  const [y, mo] = m.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, mo, 1));
};
const count = async (table: Parameters<TestApp["db"]["selectFrom"]>[0]) =>
  (await t.db.selectFrom(table).selectAll().execute()).length;

beforeAll(async () => {
  t = await createTestApp({ llm, config: CONFIG });
  app = await buildServer(t.deps);
  api = createFakeGitHubApi();
  t.deps.github = fakeGitHubFactory(api);
  current = scenarioLlm();
  loadIntentScenario(api);
  api.state.commits.set(PR_NUMBER, [makeCommit(HEAD_SHA, commitMessage("Fix"))]);
  api.state.users.set(MAYA.login, MAYA.id);
  api.state.users.set(DEV.login, DEV.id);
  api.state.permissions.set(MAYA.login, { id: MAYA.id, role: "admin" });
  api.state.permissions.set(DEV.login, { id: DEV.id, role: "write" });
  await truncateAll(t.db);
  await seedWorld(t.db);
});
afterAll(async () => {
  await app.close();
  await t.close();
});

describe("team chargeback, end to end on dummy data", () => {
  const state: { platform?: string; payments?: string; month?: string; lineId?: string } = {};

  it("E-BILL-1 the console sees billing on; only GRAFT_BILLING_ADMINS manage it", async () => {
    expect((await consoleCall("billing/status", { user: MAYA })).json()).toEqual({
      enabled: true,
      admin: true,
    });
    expect((await consoleCall("billing/status", { user: DEV })).json()).toEqual({
      enabled: true,
      admin: false,
    });
    expect((await consoleCall("billing/create", { user: DEV, name: "Rogue" })).statusCode).toBe(
      403,
    );
    const platform = await consoleCall("billing/create", { user: MAYA, name: "Platform" });
    const payments = await consoleCall("billing/create", { user: MAYA, name: "Payments" });
    expect([platform.statusCode, payments.statusCode]).toEqual([200, 200]);
    state.platform = platform.json().id;
    state.payments = payments.json().id;
  });

  it("E-BILL-2 attaching a repository needs admin rights on it", async () => {
    const attach = (user: object, teamId?: string) =>
      consoleCall("billing/repository", { user, teamId, repositoryId: REPO_ID, attached: true });
    expect((await attach(DEV, state.platform)).statusCode).toBe(403);
    expect((await attach(MAYA, state.platform)).statusCode).toBe(200);
    expect((await attach(MAYA, state.payments)).statusCode).toBe(200);
    const teams = (await consoleCall("billing/teams", { user: DEV })).json();
    expect(teams).toHaveLength(2);
    for (const team of teams) {
      expect(team.repositories).toEqual([{ id: REPO_ID, fullName: `${OWNER}/${REPO}` }]);
    }
  });

  it("E-BILL-3 an intent card's model calls land in the ledger, split across both teams", async () => {
    expect(await generateIntent(GENERATE_DATA, jobContext(t))).toBe("published");
    const [card] = await t.db.selectFrom("intent_cards").selectAll().execute();
    expect(card?.status).toBe("ok");

    const calls = await t.db.selectFrom("billing_spend_calls").selectAll().execute();
    expect(calls.length).toBe(Number(card?.llm_calls));
    expect(calls.every((c) => c.repository_name === `${OWNER}/${REPO}`)).toBe(true);
    expect(calls.every((c) => c.price_version?.startsWith("sha256:"))).toBe(true);
    // Same total as the budget ledger, which keeps one row per run.
    const spend = await t.db.selectFrom("intent_spend").selectAll().execute();
    expect(spend).toHaveLength(1);
    const ledgerCost = calls.reduce((s, c) => s + Number(c.cost_usd), 0);
    expect(ledgerCost).toBeCloseTo(Number(spend[0]?.cost_usd), 8);

    const allocations = await t.db.selectFrom("billing_spend_allocations").selectAll().execute();
    expect(allocations).toHaveLength(calls.length * 2);
    expect(allocations.reduce((s, a) => s + Number(a.cost_usd), 0)).toBeCloseTo(ledgerCost, 8);
    state.month = month(calls[0]?.spent_at ?? new Date());
  });

  it("E-BILL-4 the open statement shows one line per team; a non-admin cannot read it", async () => {
    expect(
      (await consoleCall("billing/statement", { user: DEV, month: state.month })).statusCode,
    ).toBe(403);
    const statement = (
      await consoleCall("billing/statement", { user: MAYA, month: state.month })
    ).json();
    expect(statement.closedAt).toBeNull();
    expect(statement.lines.map((l: { teamName: string }) => l.teamName).sort()).toEqual([
      "Payments",
      "Platform",
    ]);
    for (const line of statement.lines) {
      expect(line).toMatchObject({ lineType: "usage", unpricedCalls: 0 });
      expect(line.calls).toBeGreaterThan(0);
    }
  });

  it("E-BILL-5 the month-close job closes the month; the statement is then frozen", async () => {
    const closeAt = new Date(nextMonthStart(state.month ?? "").getTime() + 5 * 60_000);
    await billingCloseJob.handle({}, { ...jobContext(t), clock: { now: () => closeAt } });
    const statement = (
      await consoleCall("billing/statement", { user: MAYA, month: state.month })
    ).json();
    expect(statement.closedAt).toBe(closeAt.toISOString());
    state.lineId = statement.lines[0].id;

    // A call recorded late for that month does not change it: it becomes an adjustment later.
    await recordBillingCalls(t.db, {
      calls: [
        {
          purpose: "writer",
          model: "claude/late-model",
          usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: null,
          spentAt: new Date(nextMonthStart(state.month ?? "").getTime() - 1000).toISOString(),
        },
      ],
      repositoryId: REPO_ID,
      repositoryName: `${OWNER}/${REPO}`,
      changeId: null,
      recordedAt: closeAt,
      price: () => ({ version: null, snapshot: null }),
    });
    expect(
      (await consoleCall("billing/statement", { user: MAYA, month: state.month })).json(),
    ).toEqual(statement);
  });

  it("E-BILL-6 a correction goes to the next open month, once per operation id", async () => {
    const operationId = randomUUID();
    const body = {
      user: MAYA,
      sourcePeriod: state.month,
      sourceLineId: state.lineId,
      operationId,
      amountUsd: "-0.50",
      reason: "Provider credit",
    };
    const first = await consoleCall("billing/adjustment", body);
    const again = await consoleCall("billing/adjustment", body);
    const next = month(nextMonthStart(state.month ?? ""));
    expect(first.json()).toEqual({ period: next });
    expect(again.json()).toEqual({ period: next });
    const later = (await consoleCall("billing/statement", { user: MAYA, month: next })).json();
    const lines = later.lines as {
      description: string;
      costUsd: string | null;
      unpricedCalls: number;
    }[];
    expect(lines.filter((l) => l.description === "Provider credit")).toEqual([
      expect.objectContaining({ costUsd: "-0.50" }),
    ]);
    // The late, unpriced call: one adjustment per team, flagged unpriced.
    const late = lines.filter((l) => l.description?.startsWith("Late-recorded"));
    expect(late).toHaveLength(2);
    expect(late.every((l) => l.unpricedCalls === 1 && l.costUsd === null)).toBe(true);
  });

  it("E-BILL-7 turned off: no ledger writes, routes 404, cards unaffected", async () => {
    const before = await count("billing_spend_calls");
    t.deps.config = testConfig({ GRAFT_CONSOLE_SECRET: SECRET });
    try {
      current = scenarioLlm();
      await t.db.deleteFrom("intent_cards").execute();
      expect(await generateIntent(GENERATE_DATA, jobContext(t))).toBe("published");
      expect(await count("billing_spend_calls")).toBe(before);
      expect(await count("intent_spend")).toBe(2);
      expect((await consoleCall("billing/teams", { user: MAYA })).statusCode).toBe(404);
      expect((await consoleCall("billing/status", { user: MAYA })).json()).toEqual({
        enabled: false,
        admin: false,
      });
    } finally {
      t.deps.config = testConfig(CONFIG);
    }
  });

  it("E-BILL-8 offboarding deletes the installation's billing rows; teams stay", async () => {
    await t.db
      .updateTable("installations")
      .set({ deleted_at: FIXED_NOW })
      .where("id", "=", INSTALLATION_ID)
      .execute();
    const res = await purgeInstallation(t.db, {
      installationId: INSTALLATION_ID,
      schema: t.deps.config.pgbossSchema,
      now: FIXED_NOW,
      dryRun: false,
    });
    expect(res.counts.billing_spend_calls).toBeGreaterThan(0);
    for (const table of [
      "billing_team_repositories",
      "billing_spend_calls",
      "billing_spend_allocations",
      "billing_adjustments",
      "billing_statement_lines",
    ] as const) {
      expect(await count(table), table).toBe(0);
    }
    expect(await count("billing_teams")).toBe(2);
  });
});
