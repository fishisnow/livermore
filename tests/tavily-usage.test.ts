import { describe, expect, it } from "vitest";
import { fetchTavilyKeyUsage, isTavilyUsageDepleted } from "../src/tavily/usage.js";
import { updateMcpServer } from "../src/mcp/registry.js";
import { loadConfig } from "../src/config.js";
import { InvestmentDatabase } from "../src/storage/database.js";
import { tavilyKeyFingerprint } from "../src/tavily/keys.js";
import { applyProbeUsageToPool, getTavilyKeyPool } from "../src/tavily/pool.js";

describe("Tavily usage", () => {
  it("parses usage payload", async () => {
    const result = await fetchTavilyKeyUsage("tvly-test", {
      fetchImpl: async () => new Response(JSON.stringify({
        key: { usage: 42, limit: 1000, search_usage: 30 },
        account: { current_plan: "Bootstrap", plan_usage: 42, plan_limit: 1000 },
      })),
    });
    expect(result).toEqual({
      ok: true,
      usage: {
        usage: 42,
        limit: 1000,
        searchUsage: 30,
        currentPlan: "Bootstrap",
        planUsage: 42,
        planLimit: 1000,
      },
    });
  });

  it("patches Tavily keys by fingerprint without resending secrets", () => {
    const database = new InvestmentDatabase(":memory:");
    updateMcpServer(database, "tavily", { apiKey: "alpha\nbeta" });
    const before = database.getMcpServer("tavily")!;
    const alphaFp = tavilyKeyFingerprint("alpha");
    updateMcpServer(database, "tavily", {
      tavilyKeyPatch: { removeFingerprints: [alphaFp], add: ["gamma"] },
    });
    const keys = JSON.parse(database.getMcpServer("tavily")!.apiKeysJson || "[]") as string[];
    expect(keys).toEqual(["beta", "gamma"]);
    expect(before.apiKeysJson).toContain("alpha");
    database.close();
  });

  it("resets exhausted flags from actual usage, not a previous error", () => {
    const database = new InvestmentDatabase(":memory:");
    const config = loadConfig({ TAVILY_API_KEYS: "still-has-quota,really-empty" });
    updateMcpServer(database, "tavily", { apiKeys: ["still-has-quota", "really-empty"], enabled: true });
    const pool = getTavilyKeyPool(database, config);
    pool.markExhausted("still-has-quota");
    expect(pool.pickKey()).toBe("really-empty");
    const report: { keys: Array<{ index: number; usage: { usage: number; limit: number }; poolExhausted?: boolean }> } = {
      keys: [
        { index: 1, usage: { usage: 120, limit: 1000 } },
        { index: 2, usage: { usage: 1000, limit: 1000 } },
      ],
    };
    applyProbeUsageToPool(pool, ["still-has-quota", "really-empty"], report);
    expect(isTavilyUsageDepleted(report.keys[0]!.usage)).toBe(false);
    expect(report.keys[0]!.poolExhausted).toBe(false);
    expect(report.keys[1]!.poolExhausted).toBe(true);
    expect(pool.pickKey()).toBe("still-has-quota");
    database.close();
  });
});