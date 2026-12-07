import { describe, expect, it } from "vitest";
import { createFakeLlm } from "../../src/llm/fake.js";
import { createRouterLlm } from "../../src/llm/router.js";
import { remainderOffset, splitShare } from "../../src/modules/billing/ledger.js";
import { billingPriceInfo } from "../../src/modules/billing/record.js";
import { testConfig } from "../helpers/config.js";

describe("chargeback split", () => {
  it("U-BILL-1 shares always add up to the total, whatever the offset", () => {
    for (const total of [0, 1, 2, 7, 100, 14_500_000]) {
      for (const count of [1, 2, 3, 7]) {
        for (let offset = 0; offset < count; offset++) {
          const shares = Array.from({ length: count }, (_, i) =>
            splitShare(total, count, i, offset),
          );
          expect(shares.reduce((s, n) => s + n, 0)).toBe(total);
          expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it("U-BILL-2 the remainder starts at the offset", () => {
    expect([0, 1, 2].map((i) => splitShare(1, 3, i, 0))).toEqual([1, 0, 0]);
    expect([0, 1, 2].map((i) => splitShare(1, 3, i, 2))).toEqual([0, 0, 1]);
    expect([0, 1, 2].map((i) => splitShare(2, 3, i, 2))).toEqual([1, 0, 1]);
  });

  it("U-BILL-3 the offset is stable per call id and in range", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(remainderOffset(id, 3)).toBe(remainderOffset(id, 3));
    for (let i = 0; i < 50; i++) {
      const o = remainderOffset(`call-${i}`, 4);
      expect(o).toBeGreaterThanOrEqual(0);
      expect(o).toBeLessThan(4);
    }
  });
});

describe("chargeback price info", () => {
  it("U-BILL-4 a client without its own pricing uses the built-in Claude table", () => {
    const llm = createFakeLlm(() => ({ json: {} }));
    expect(billingPriceInfo(llm, "claude-sonnet-5-5")).toMatchObject({
      version: expect.stringMatching(/^sha256:[0-9a-f]{16}$/),
      snapshot: { input: expect.any(Number), output: expect.any(Number) },
    });
    expect(billingPriceInfo(llm, "unknown-model")).toEqual({ version: null, snapshot: null });
  });

  it("U-BILL-5 the router prices a Copilot response alias by its own prices, without routing it", () => {
    const registry = testConfig({
      ANTHROPIC_API_KEY: "test-key",
      GRAFT_LLM_PROVIDERS: `
providers:
  - id: claude
    kind: anthropic
  - id: copilot
    kind: copilot
    installations: [7]
    fallbackModels: {configured: claude/claude-haiku-5-5}
    prices:
      reported-alias: {input: 4, output: 8}
roles:
  fast: claude/claude-haiku-5-5
  strong: copilot/configured
`,
    }).llmRegistry;
    const routes = (registry?.providers ?? []).map((provider) => ({
      provider,
      client: createFakeLlm(() => ({ json: {} })),
    }));
    const llm = createRouterLlm(routes);
    const alias = billingPriceInfo(llm, "copilot/reported-alias");
    expect(alias.snapshot).toMatchObject({ input: 4, output: 8 });
    // A model Copilot answered with but nobody priced: unpriced, and no throw.
    expect(billingPriceInfo(llm, "copilot/unpriced-alias")).toEqual({
      version: null,
      snapshot: null,
    });
    // The same rates give the same version.
    expect(billingPriceInfo(llm, "copilot/reported-alias").version).toBe(alias.version);
    expect(billingPriceInfo(llm, "claude/claude-haiku-5-5").version).not.toBe(alias.version);
  });
});
