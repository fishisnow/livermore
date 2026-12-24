import { afterEach, describe, expect, it, vi } from "vitest";
import { InvestmentDatabase } from "../src/storage/database.js";
import { parseMarket, refreshRiskMarket, refreshDuePoliticalRisks } from "../src/political-risk/polymarket.js";

const draft = {
  title: "出口限制法案", question: "法案能否在年底前通过？", impact: "限制出口，影响设备企业收入。",
  severity: 4, marketSlug: "export-bill", adverseOutcome: "Yes",
  sourceUrl: "https://example.com/bill",
};
const market = { question: "Will the export bill pass?", outcomes: '["No","Yes"]',
  outcomePrices: '["0.7","0.3"]', liquidity: "1200", closed: false };
afterEach(() => vi.unstubAllGlobals());

describe("political risk tracking", () => {
  it("uses the real adverse outcome price and retains an independent daily research watch", async () => {
    const db = new InvestmentDatabase(":memory:");
    try {
      const saved = db.politicalRisks.create(draft, "chat");
      expect(saved.created).toBe(true);
      expect(db.watches.getWatch(saved.risk.watchId)?.status).toBe("active");
      expect(db.politicalRisks.create({ ...draft, title: "同一法案" }, "briefing").created).toBe(false);
      const { listRadar } = await import("../src/watch/service.js");
      const { loadConfig } = await import("../src/config.js");
      const radar = db.watches.insertWatch({
        title: "存储估值", question: "存储估值是否正在重定价？", rationale: "跟踪估值变化。",
        origin: "user", scope: { focus: ["估值"], symbols: [], sectors: [], queries: [] },
      });
      db.watches.activate(radar.id, new Date().toISOString());
      const listed = listRadar(db, loadConfig({ TRACING_ENABLED: "false" }));
      expect(listed.tracking.map(item => item.id)).toEqual([radar.id]);
      expect(listed.ended.some(item => item.id === saved.risk.watchId)).toBe(false);
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => market });
      vi.stubGlobal("fetch", fetch);
      expect(await refreshRiskMarket(db, saved.risk)).toMatchObject({ yes: 0.3, no: 0.7, liquidity: 1200 });
      expect(db.politicalRisks.detail(saved.risk).dailySnapshots).toHaveLength(1);
      await refreshDuePoliticalRisks(db);
      expect(fetch).toHaveBeenCalledTimes(1);
      db.watches.setStatus(saved.risk.watchId, "ended", new Date().toISOString());
      await refreshDuePoliticalRisks(db, Date.now() + 7200000);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("keeps an unknown market probability and does not erase the last successful quote", async () => {
    const db = new InvestmentDatabase(":memory:");
    try {
      const { risk } = db.politicalRisks.create({ ...draft, marketSlug: "" }, "user");
      expect(risk.marketSlug).toBeUndefined();
      const bound = db.politicalRisks.bindMarket(risk.id, { marketSlug: "export-bill", adverseOutcome: "No" });
      expect(bound.adverseOutcome).toBe("No");
      db.politicalRisks.saveSnapshot(risk.id, parseMarket(market, "2026-12-22T09:00:00Z"));
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
      await refreshRiskMarket(db, bound);
      const detail = db.politicalRisks.detail(bound);
      expect(detail.snapshots[0]).toMatchObject({ yes: null, no: null, error: "offline" });
      expect(detail.dailySnapshots[0]?.no).toBe(0.7);
      expect(() => parseMarket({ ...market, outcomePrices: '["","0.3"]' })).toThrow();
    } finally { db.close(); }
  });
});

describe("manual political risk creation", () => {
  it("takes only the user's event, asks the Agent to generate the fields and starts tracking", async () => {
    const { createPoliticalRiskFromEvent } = await import("../src/political-risk/create-from-event.js");
    const { loadConfig } = await import("../src/config.js");
    const { Telemetry } = await import("../src/observability/telemetry.js");
    const config = loadConfig({ TRACING_ENABLED: "false" });
    const db = new InvestmentDatabase(":memory:");
    const telemetry = Telemetry.create(config);
    try {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => market }));
      const createAgent = vi.fn(async (_config, options) => ({
        subscribe: () => () => {},
        abort: () => {},
        state: {},
        async prompt(prompt: string) {
          expect(prompt).toContain("出口限制法案可能通过");
          const submit = options.tools.find((tool: { name: string }) => tool.name === "submit_political_risk");
          expect(options.tools.some((tool: { name: string }) => tool.name === "create_political_risk")).toBe(false);
          await submit.execute("draft", { ...draft, initialAssessment: "法案已经提交，表决日期待确认。" });
        },
      }));
      const saved = await createPoliticalRiskFromEvent({ event: "出口限制法案可能通过" },
        { config, database: db, telemetry }, createAgent as never);
      expect(saved.risk).toMatchObject({
        origin: "user", originalEvent: "出口限制法案可能通过",
        title: draft.title, question: draft.question, impact: draft.impact,
        severity: 4, marketSlug: "export-bill", initialAssessment: "法案已经提交，表决日期待确认。",
      });
      expect(db.watches.getWatch(saved.risk.watchId)?.status).toBe("active");
      expect(db.politicalRisks.snapshots(saved.risk.id)[0]?.yes).toBe(0.3);
      const duplicate = await createPoliticalRiskFromEvent({ event: "出口限制法案可能通过" },
        { config, database: db, telemetry }, createAgent as never);
      expect(duplicate.created).toBe(false);
      expect(duplicate.risk.id).toBe(saved.risk.id);
      expect(createAgent).toHaveBeenCalledTimes(1);
    } finally { db.close(); await telemetry.shutdown(); }
  });

  it("preserves an empty risk list when Agent generation fails", async () => {
    const { createPoliticalRiskFromEvent } = await import("../src/political-risk/create-from-event.js");
    const { loadConfig } = await import("../src/config.js");
    const { Telemetry } = await import("../src/observability/telemetry.js");
    const config = loadConfig({ TRACING_ENABLED: "false" });
    const db = new InvestmentDatabase(":memory:");
    const telemetry = Telemetry.create(config);
    try {
      const createAgent = vi.fn(async () => ({
        subscribe: () => () => {},
        abort: () => {},
        state: { errorMessage: "模型暂不可用" },
        prompt: async () => {},
      }));
      await expect(createPoliticalRiskFromEvent({ event: "政治事件" },
        { config, database: db, telemetry }, createAgent as never)).rejects.toThrow("模型暂不可用");
      expect(db.politicalRisks.list()).toEqual([]);
      await expect(createPoliticalRiskFromEvent({ event: "  " },
        { config, database: db, telemetry }, createAgent as never)).rejects.toThrow("请输入政治风险事件");
      expect(createAgent).toHaveBeenCalledTimes(1);
    } finally { db.close(); await telemetry.shutdown(); }
  });
});

describe("political risk workspace data", () => {
  it("loads official historical prices for the actual adverse outcome", async () => {
    const { loadRiskMarketHistory } = await import("../src/political-risk/history.js");
    const { createMcpServer } = await import("../src/mcp/registry.js");
    const db = new InvestmentDatabase(":memory:");
    try {
      createMcpServer(db, { name: "Polymarket", url: "https://mcp.polymarket.com/mcp" });
      const { risk } = db.politicalRisks.create({ ...draft, adverseOutcome: "No" }, "user");
      const callTool = vi.fn(async (name: string) => ({ content: [{ type: "text", text: JSON.stringify(name === "get_market"
        ? { outcomes: [{ label: "Yes", tokenId: "111" }, { label: "No", tokenId: "222", probability: 0.7, priceChange: { oneDay: 0.12 } }] }
        : { points: [{ t: "2026-12-22T09:00:00Z", p: 0.58 }, { t: "2026-12-23T09:00:00Z", p: 0.7 }, { t: "invalid", p: 2 }] }) }] }));
      const result = await loadRiskMarketHistory(db, risk, "1w", () => ({
        connect: async () => {}, close: async () => {}, listToolDescriptors: async () => [], callTool,
      }));
      expect(callTool).toHaveBeenCalledWith("get_price_history", { tokenId: "222", venue: "international", window: "1w", maxPoints: 200 });
      expect(result).toMatchObject({ source: "polymarket", probability: 0.7, dayChange: 0.12 });
      expect(result.points).toEqual([
        { at: "2026-12-22T09:00:00.000Z", probability: 0.58 },
        { at: "2026-12-23T09:00:00.000Z", probability: 0.7 },
      ]);
      expect(db.politicalRisks.snapshots(risk.id)).toEqual([]);
    } finally { db.close(); }
  });

  it("enriches a legacy risk after the watch Agent completes a structured check", async () => {
    const { checkWatch } = await import("../src/watch/service.js");
    const { loadConfig } = await import("../src/config.js");
    const { Telemetry } = await import("../src/observability/telemetry.js");
    const config = loadConfig({ TRACING_ENABLED: "false" });
    const telemetry = Telemetry.create(config);
    const db = new InvestmentDatabase(":memory:");
    try {
      const { risk } = db.politicalRisks.create(draft, "user");
      expect(risk.presentation).toBeUndefined();
      const presentation = {
        shortTitle: "出口限制法案",
        milestones: [{ title: "等待表决", status: "current" as const }],
        assetImpacts: [{ asset: "设备企业", direction: "negative" as const, reason: "出口收入风险" }],
        marketRelationship: "预测成法，实际执行尚待确认。",
      };
      await checkWatch(db, risk.watchId, { config, database: db, telemetry, runAgent: async () => ({
        ok: true, message: "", evidence: [], queries: ["出口限制法案"], summary: "等待表决。",
        agentNote: "", narrativePatch: null, turnCount: 1, searchUsed: true,
        politicalRiskPresentation: presentation,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, cost: 0, costCurrency: "USD" },
      }) });
      expect(db.politicalRisks.get(risk.id)).toMatchObject({ ...draft, presentation });
      db.politicalRisks.updatePresentation(risk.watchId, { summary: "新变化" });
      expect(db.politicalRisks.get(risk.id)?.presentation).toMatchObject({ ...presentation, summary: "新变化" });
    } finally { db.close(); await telemetry.shutdown(); }
  });
});
