import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../src/config.js";
import { Telemetry } from "../src/observability/telemetry.js";
import {
  buildAgentPrompt,
  evaluateRisk,
  runPortfolioRiskCheck,
} from "../src/portfolio/risk-check.js";
import { portfolioRiskInstructions } from "../src/portfolio/risk-instructions.js";
import { InvestmentDatabase } from "../src/storage/database.js";
import { previousTradingDay } from "../src/market/trading-day.js";

describe("portfolio ledger", () => {
  it("creates, updates and removes manually maintained positions", () => {
    const database = new InvestmentDatabase(":memory:");
    const created = database.createPosition({
      symbol: "600519.sh",
      quantity: 100,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 1_420.5,
    });

    expect(created).toMatchObject({
      symbol: "600519.SH",
      quantity: 100,
      costBasis: 1_420.5,
      alertAbove: null,
      alertBelow: null,
      severity: null,
      atrStopLoss: null,
    });

    const updated = database.updatePosition(created.id, {
      symbol: "600519.SH",
      quantity: 200,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 1_400,
      alertAbove: 1_500,
      alertBelow: 1_300,
    });
    expect(updated).toMatchObject({ quantity: 200, costBasis: 1_400, alertAbove: 1_500, alertBelow: 1_300 });
    database.setPriceAlertFired(created.id, "above", "2026-08-01T00:00:00.000Z");
    const kept = database.updatePosition(created.id, {
      symbol: "600519.SH",
      quantity: 200,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 1_400,
      alertAbove: 1_500,
      alertBelow: 1_300,
    });
    expect(kept?.alertAboveFiredAt).toBe("2026-08-01T00:00:00.000Z");
    const reset = database.updatePosition(created.id, {
      symbol: "600519.SH",
      quantity: 200,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 1_400,
      alertAbove: 1_600,
      alertBelow: 1_300,
    });
    expect(reset).toMatchObject({ alertAbove: 1_600, alertAboveFiredAt: null, alertBelowFiredAt: null });
    const stopped = database.createPosition({
      symbol: "00700.HK",
      quantity: 10,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 300,
      atr: 8,
      atrStopLoss: 360,
    });
    const edited = database.updatePosition(stopped.id, {
      symbol: "00700.HK",
      quantity: 20,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 310,
      atr: 99,
      atrStopLoss: 1,
    });
    expect(edited).toMatchObject({ quantity: 20, costBasis: 310, atr: 8, atrStopLoss: 360 });
    expect(created.atrStopFiredAt).toBeNull();
    database.setAtrStopAlertFired(created.id, "2026-08-02T00:00:00.000Z");
    expect(database.getPosition(created.id)?.atrStopFiredAt).toBe("2026-08-02T00:00:00.000Z");
    const moved = database.updatePosition(created.id, {
      symbol: "000001.SZ",
      quantity: 200,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 1_400,
      alertAbove: 1_600,
      alertBelow: 1_300,
    });
    expect(moved?.atrStopFiredAt).toBeNull();
    expect(database.listPositions()).toHaveLength(2);
    expect(database.deletePosition(created.id)).toBe(true);
    expect(database.deletePosition(stopped.id)).toBe(true);
    expect(database.listPositions()).toEqual([]);
    expect(database.getAtrStopMultiplier()).toBe(2);
    expect(database.setAtrStopMultiplier(2.5)).toBe(2.5);
    expect(database.getAtrStopMultiplier()).toBe(2.5);
    expect(() => database.setAtrStopMultiplier(0)).toThrow(/ATR 倍数/);
    database.close();
  });

  it("adds price-alert and ATR columns when opening an older database", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "livermore-portfolio-migrate-"));
    const filename = path.join(directory, "legacy.db");
    const raw = new DatabaseSync(filename);
    raw.exec(`
      CREATE TABLE portfolio_positions (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, quantity REAL NOT NULL,
        purchased_at TEXT NOT NULL, cost_basis REAL NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE position_risk_checks (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, position_id TEXT NOT NULL,
        checked_at TEXT NOT NULL, name TEXT, current_price REAL, pnl_pct REAL, day_change_pct REAL,
        main_net_inflow REAL, severity TEXT NOT NULL, risk_summary TEXT NOT NULL,
        signals_json TEXT NOT NULL, raw_data_json TEXT NOT NULL, alerted_at TEXT
      );
    `);
    raw.close();
    const database = new InvestmentDatabase(filename);
    try {
      const created = database.createPosition({
        symbol: "600519.SH",
        quantity: 10,
        purchasedAt: "2026-07-01T01:30:00.000Z",
        costBasis: 1400,
        alertAbove: 1600,
        alertBelow: 1200,
      });
      expect(created).toMatchObject({ alertAbove: 1600, alertBelow: 1200, atrStopLoss: null });
    } finally {
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("joins the latest risk snapshot into a position", () => {
    const database = new InvestmentDatabase(":memory:");
    const position = database.createPosition({
      symbol: "000001.SZ",
      quantity: 1_000,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 12,
    });
    const runId = database.startRun({
      task: "portfolio-risk-check",
      mode: "hourly",
      scheduledAt: "2026-07-23T02:30:00.000Z",
      idempotencyKey: "portfolio-risk-check:2026-07-23:1000",
    });
    database.savePositionRiskCheck({
      runId,
      positionId: position.id,
      checkedAt: "2026-07-23T02:30:00.000Z",
      name: "平安银行",
      currentPrice: 10.8,
      pnlPct: -10,
      dayChangePct: -3,
      mainNetInflow: -100_000,
      severity: "critical",
      signals: ["持仓亏损达到风险线"],
      rawData: { source: "eastmoney", mainNetInflow: -100_000 },
    });

    const checkedAt = new Date("2026-07-23T02:30:00.000Z");
    expect(database.getPosition(position.id, checkedAt)).toMatchObject({
      latestName: "平安银行",
      latestPrice: 10.8,
      pnlPct: -10,
      mainNetInflow: -100_000,
      severity: "critical",
      riskSummary: "持仓亏损达到风险线",
      lastCheckedAt: "2026-07-23T02:30:00.000Z",
    });
    database.updatePositionLiveQuote(position.id, 11.4, 2.5);
    expect(database.getPosition(position.id)).toMatchObject({
      latestPrice: 11.4,
      dayChangePct: 2.5,
      pnlPct: -5,
      severity: "critical",
    });
    database.close();
  });
});

describe("main net inflow freshness", () => {
  it("treats the previous weekday as the previous trading day", () => {
    expect(previousTradingDay("2026-12-08")).toBe("2026-12-07");
    expect(previousTradingDay("2026-12-07")).toBe("2026-12-04");
    expect(previousTradingDay("2026-12-06")).toBe("2026-12-04");
  });

  it("shows a mainland measurement from today or the previous trading day", () => {
    const database = new InvestmentDatabase(":memory:");
    const aShare = database.createPosition({
      symbol: "000001.SZ",
      quantity: 100,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 12,
    });
    const tencent = database.createPosition({
      symbol: "HK00700",
      quantity: 100,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 300,
    });
    const fridayOnly = database.createPosition({
      symbol: "600519.SH",
      quantity: 1,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 1,
    });
    const runId = database.startRun({
      task: "portfolio-risk-check",
      mode: "hourly",
      scheduledAt: "2026-12-08T02:00:00.000Z",
      idempotencyKey: "portfolio-risk-check:flow-window",
    });
    const tuesday = new Date("2026-12-08T02:00:00.000Z");
    saveFlow(database, runId, aShare.id, "2026-12-07T02:00:00.000Z", -100_000);
    saveFlow(database, runId, tencent.id, "2026-12-07T02:00:00.000Z", 293_123_050);
    saveFlow(database, runId, fridayOnly.id, "2026-12-04T02:00:00.000Z", 50);
    expect(database.getPosition(aShare.id, tuesday)?.mainNetInflow).toBe(-100_000);
    expect(database.getPosition(tencent.id, tuesday)?.mainNetInflow).toBeNull();
    expect(database.getPosition(fridayOnly.id, tuesday)?.mainNetInflow).toBeNull();
    expect(database.getPosition(fridayOnly.id, new Date("2026-12-07T02:00:00.000Z"))?.mainNetInflow).toBe(50);

    database.savePositionRiskCheck({
      runId,
      positionId: aShare.id,
      checkedAt: "2026-12-08T03:00:00.000Z",
      severity: "normal",
      signals: ["未触发"],
      rawData: { source: "futuapi" },
    });
    expect(database.getPosition(aShare.id, tuesday)?.mainNetInflow).toBe(-100_000);
    database.close();
  });

  it("does not copy an older main net inflow onto a later check", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "livermore-flow-"));
    const file = path.join(directory, "livermore.db");
    const database = new InvestmentDatabase(file);
    try {
      const position = database.createPosition({
        symbol: "HK00700",
        quantity: 100,
        purchasedAt: "2026-07-01T01:30:00.000Z",
        costBasis: 300,
      });
      const runId = database.startRun({
        task: "portfolio-risk-check",
        mode: "hourly",
        scheduledAt: "2026-12-07T08:00:00.000Z",
        idempotencyKey: "portfolio-risk-check:no-copy",
      });
      database.savePositionRiskCheck({
        runId,
        positionId: position.id,
        checkedAt: "2026-07-27T12:40:34.431Z",
        mainNetInflow: 293_123_050,
        severity: "normal",
        signals: ["旧测量"],
        rawData: { mainNetInflow: 293_123_050 },
      });
      database.savePositionRiskCheck({
        runId,
        positionId: position.id,
        checkedAt: "2026-12-07T08:00:14.472Z",
        severity: "normal",
        signals: ["无资金流"],
        rawData: { source: "futuapi" },
      });
      database.close();
      const stored = new DatabaseSync(file);
      const latest = stored.prepare(`
        SELECT main_net_inflow FROM position_risk_checks ORDER BY checked_at DESC LIMIT 1
      `).get() as { main_net_inflow: number | null };
      expect(latest.main_net_inflow).toBeNull();
      stored.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

function saveFlow(
  database: InvestmentDatabase,
  runId: string,
  positionId: string,
  checkedAt: string,
  mainNetInflow: number,
): void {
  database.savePositionRiskCheck({
    runId,
    positionId,
    checkedAt,
    mainNetInflow,
    severity: "normal",
    signals: ["资金流"],
    rawData: { mainNetInflow },
  });
}

describe("Feishu conversation ledger", () => {
  it("auto-subscribes direct chats and deduplicates inbound messages", () => {
    const database = new InvestmentDatabase(":memory:");
    const conversation = database.upsertFeishuConversation({
      chatId: "oc_direct",
      chatType: "p2p",
      senderId: "ou_user",
      seenAt: "2026-07-28T01:00:00.000Z",
    });
    expect(conversation.subscribedReports).toBe(true);
    expect(database.listFeishuReportRecipients()).toHaveLength(1);
    expect(database.claimFeishuMessage({
      messageId: "om_message",
      chatId: "oc_direct",
      receivedAt: "2026-07-28T01:00:00.000Z",
    })).toBe(true);
    expect(database.claimFeishuMessage({
      messageId: "om_message",
      chatId: "oc_direct",
      receivedAt: "2026-07-28T01:00:01.000Z",
    })).toBe(false);
    expect(database.setFeishuReportSubscription("oc_direct", false)).toBe(true);
    expect(database.listFeishuReportRecipients()).toEqual([]);
    database.close();
  });

  it("does not subscribe a group until explicitly enabled", () => {
    const database = new InvestmentDatabase(":memory:");
    database.upsertFeishuConversation({
      chatId: "oc_group",
      chatType: "group",
      senderId: "ou_user",
      seenAt: "2026-07-28T01:00:00.000Z",
    });
    expect(database.listFeishuReportRecipients()).toEqual([]);
    database.setFeishuReportSubscription("oc_group", true);
    expect(database.listFeishuReportRecipients()[0]).toMatchObject({
      chatId: "oc_group",
      subscribedReports: true,
    });
    database.close();
  });
});

describe("portfolio risk policy", () => {
  it("tells the Agent that costs are adjusted and requires one concrete action per position", () => {
    const prompt = buildAgentPrompt([{
      id: "position-1",
      symbol: "600487.SH",
      quantity: 400,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 102,
      alertAbove: null,
      alertBelow: null,
      alertAboveFiredAt: null,
      alertBelowFiredAt: null,
      atrStopFiredAt: null,
      mainNetInflow: null,
      createdAt: "2026-07-01T01:30:00.000Z",
      updatedAt: "2026-07-01T01:30:00.000Z",
      latestName: null,
      latestPrice: null,
      pnlPct: null,
      dayChangePct: null,
      atr: null,
      atrStopLoss: null,
      severity: null,
      riskSummary: null,
      lastCheckedAt: null,
    }], "2026-07-28", "1000", "Asia/Shanghai");

    expect(prompt).toContain("复权后单位成本");
    expect(prompt).toContain("\"costBasisAdjusted\": true");
    expect(prompt).not.toContain("买入、持有或卖出");
    expect(prompt).not.toContain("## 持仓说明");
    expect(prompt).not.toContain("逐只完整分析");
    expect(portfolioRiskInstructions).toContain("## 简明总结");
    expect(portfolioRiskInstructions).toContain("## 持仓说明");
    expect(portfolioRiskInstructions).not.toContain("飞书");
    expect(prompt).not.toContain("飞书");
    expect(prompt).toContain("不得再询问或推测成本价是否复权");
    expect(portfolioRiskInstructions).toContain("港股不适用“主力净流入”指标");
    expect(portfolioRiskInstructions).toContain("query_futu_news");
    expect(portfolioRiskInstructions).toContain("query_hk_southbound_flow");
  });

  it("keeps the portfolio document free of a Feishu-only section", () => {
    expect(portfolioRiskInstructions).not.toContain("飞书风险摘要");
    expect(portfolioRiskInstructions).toContain("## 简明总结");
    expect(portfolioRiskInstructions).toContain("## 风险优先级");
  });

  it("classifies loss and intraday drawdown thresholds deterministically", () => {
    expect(evaluateRisk({ currentPrice: 10, pnlPct: -4.9, dayChangePct: -1 }).severity).toBe("normal");
    expect(evaluateRisk({ currentPrice: 10, pnlPct: -5, dayChangePct: -1 }).severity).toBe("warning");
    expect(evaluateRisk({ currentPrice: 10, pnlPct: -10, dayChangePct: -1 }).severity).toBe("critical");
    expect(evaluateRisk({ currentPrice: 10, pnlPct: 2, dayChangePct: -7 }).severity).toBe("critical");
  });

  it("warns on missing prices, falling outflows and overheated RSI", () => {
    expect(evaluateRisk({}).signals).toContain("缺少最新价，无法计算持仓盈亏");
    expect(evaluateRisk({
      currentPrice: 10,
      pnlPct: 1,
      dayChangePct: -1,
      mainNetInflow: -1,
    }).signals).toContain("股价下跌且主力资金净流出");
    expect(evaluateRisk({ currentPrice: 10, pnlPct: 1, dayChangePct: 1, rsi: 80 }).severity).toBe("warning");
  });

  it("uses Futu quotes and only East Money fund flow while code retains final risk policy", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "livermore-portfolio-"));
    const database = new InvestmentDatabase(":memory:");
    database.createPosition({
      symbol: "000001.SZ",
      quantity: 1_000,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 12,
      atr: 0.5,
      atrStopLoss: 9.5,
    });
    const config = loadConfig({ TRACING_ENABLED: "false", MACOS_NOTIFICATIONS_ENABLED: "false" });
    const telemetry = Telemetry.create(config);
    try {
      const result = await runPortfolioRiskCheck({
        config,
        database,
        telemetry,
        reportDirectory: directory,
        now: new Date("2026-07-24T02:30:00.000Z"),
        queryMainFundFlow: async () => ({
          source: "eastmoney",
          query: "000001.SZ",
          endpoint: "https://push2.eastmoney.com/api/qt/ulist.np/get",
          success: true,
          rows: [{
            symbol: "000001.SZ",
            code: "000001",
            mainNetInflow: -100_000,
            raw: {},
          }],
        }),
        runAgent: async () => ({
          analysis: "平安银行价格走弱，需人工复核资金面。行情与技术指标来自 Futu，主力资金来自东方财富。",
          futuResults: [{
            source: "futuapi",
            rows: [{
              requestedSymbol: "000001.SZ",
              symbol: "000001.SZ",
              futuCode: "SZ.000001",
              name: "平安银行",
              currentPrice: 10.8,
              dayChangePct: -4.5,
              rsi: 35,
              macd: -0.12,
              atr: 0.42,
              atrStopLoss: 8,
              raw: { klineCount: 120 },
            }],
          }],
          fundFlowResults: [{
            source: "eastmoney",
            query: "000001.SZ",
            endpoint: "https://push2.eastmoney.com/api/qt/ulist.np/get",
            success: true,
            rows: [{
              symbol: "000001.SZ",
              code: "000001",
              name: "平安银行",
              mainNetInflow: -100_000,
              raw: { 证券代码: "000001.SZ", 最新价: "99.99", 主力净流入: -100_000 },
            }],
          }],
          usage: {
            inputTokens: 120,
            outputTokens: 40,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 5,
            cost: 0.002,
            costCurrency: "CNY",
          },
          skillReadCount: 2,
          futuQueryCount: 1,
          newsQueryCount: 1,
          fundFlowQueryCount: 1,
        }),
      });

      expect(result).toMatchObject({ checked: 1, warningCount: 0, criticalCount: 1 });
      expect(database.getRun(result.runId)).toMatchObject({
        inputTokens: 120,
        outputTokens: 40,
        cost: 0.002,
        costCurrency: "CNY",
      });
      expect(database.listPositions(new Date("2026-07-24T02:30:00.000Z"))[0]).toMatchObject({
        latestName: "平安银行",
        latestPrice: 10.8,
        atr: 0.42,
        atrStopLoss: 9.96,
        mainNetInflow: -100_000,
        severity: "critical",
      });
      const report = await readFile(result.reportPath, "utf8");
      const alert = database.listAlerts()[0];
      expect(alert?.body).toContain("平安银行价格走弱，需人工复核资金面");
      expect(alert?.body).toContain("以上内容仅供研究参考，不构成投资建议。");
      expect(alert?.body).not.toContain("飞书");
      expect(report).toContain("Agent 辅助研判");
      expect(report).toContain("ATR止损");
      expect(report).toContain("9.96");
      expect(report).not.toContain("9.50");
      expect(report).not.toContain("8.00");
      expect(report).not.toContain("99.99");
    } finally {
      await telemetry.shutdown();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("continues the deterministic review when East Money fund-flow query fails", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "livermore-portfolio-fundflow-"));
    const database = new InvestmentDatabase(":memory:");
    database.createPosition({
      symbol: "000001.SZ",
      quantity: 100,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 10,
    });
    const config = loadConfig({ TRACING_ENABLED: "false", MACOS_NOTIFICATIONS_ENABLED: "false" });
    const telemetry = Telemetry.create(config);
    try {
      const result = await runPortfolioRiskCheck({
        config,
        database,
        telemetry,
        reportDirectory: directory,
        now: new Date("2026-07-24T03:30:00.000Z"),
        queryMainFundFlow: async () => ({
          source: "eastmoney",
          query: "000001.SZ",
          endpoint: "https://push2.eastmoney.com/api/qt/ulist.np/get",
          success: false,
          message: "East Money fund-flow HTTP 502",
          rows: [],
        }),
        runAgent: async () => ({
          analysis: "Futu 行情正常；东方财富资金流向查询失败，主力资金暂缺。",
          futuResults: [{
            source: "futuapi",
            rows: [{
              requestedSymbol: "000001.SZ",
              symbol: "000001.SZ",
              name: "平安银行",
              currentPrice: 10.2,
              dayChangePct: 1,
              rsi: 50,
              macd: 0.1,
              raw: { klineCount: 80, indicatorEngine: "Futu OpenD" },
            }],
          }],
          fundFlowResults: [{
            source: "eastmoney",
            query: "000001.SZ",
            endpoint: "https://push2.eastmoney.com/api/qt/ulist.np/get",
            success: false,
            message: "East Money fund-flow HTTP 502",
            rows: [],
          }],
          usage: {
            inputTokens: 100,
            outputTokens: 30,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            cost: 0,
            costCurrency: "CNY",
          },
          skillReadCount: 1,
          futuQueryCount: 1,
          newsQueryCount: 1,
          fundFlowQueryCount: 1,
        }),
      });

      expect(result).toMatchObject({ checked: 1, warningCount: 0, criticalCount: 0 });
      const report = await readFile(result.reportPath, "utf8");
      expect(report).toContain("本次查询失败，主力资金字段暂缺");
      expect(database.listPositions()[0]).toMatchObject({
        latestPrice: 10.2,
        mainNetInflow: null,
        severity: "normal",
      });
    } finally {
      await telemetry.shutdown();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("sends a price alert once until the price returns inside the band", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "livermore-price-alert-"));
    const database = new InvestmentDatabase(":memory:");
    database.createPosition({
      symbol: "000001.SZ",
      quantity: 100,
      purchasedAt: "2026-07-01T01:30:00.000Z",
      costBasis: 12,
      alertBelow: 11,
    });
    const config = loadConfig({ TRACING_ENABLED: "false", MACOS_NOTIFICATIONS_ENABLED: "false" });
    const telemetry = Telemetry.create(config);
    const quote = (currentPrice: number) => ({
      analysis: "价格已进入下跌预警区间，需人工复核。",
      futuResults: [{
        source: "futuapi" as const,
        rows: [{
          requestedSymbol: "000001.SZ",
          symbol: "000001.SZ",
          name: "平安银行",
          currentPrice,
          dayChangePct: -1,
          raw: { klineCount: 120 },
        }],
      }],
      fundFlowResults: [],
      usage: {
        inputTokens: 10,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0,
        costCurrency: "CNY",
      },
      skillReadCount: 1,
      futuQueryCount: 1,
      newsQueryCount: 1,
      fundFlowQueryCount: 0,
    });
    try {
      const queryMainFundFlow = async () => ({
        source: "eastmoney" as const,
        query: "000001.SZ",
        endpoint: "https://push2.eastmoney.com/api/qt/ulist.np/get",
        success: true,
        rows: [{ symbol: "000001.SZ", code: "000001", mainNetInflow: 1_000, raw: {} }],
      });
      await runPortfolioRiskCheck({
        config, database, telemetry, reportDirectory: directory, force: true,
        now: new Date("2026-07-24T02:30:00.000Z"),
        queryMainFundFlow,
        runAgent: async () => quote(10.8),
      });
      await runPortfolioRiskCheck({
        config, database, telemetry, reportDirectory: directory, force: true,
        now: new Date("2026-07-24T03:30:00.000Z"),
        queryMainFundFlow,
        runAgent: async () => quote(10.5),
      });
      const firstTitles = database.listAlerts().map((item) => item.title);
      expect(firstTitles.filter((title) => title.startsWith("Livermore 价格预警"))).toEqual(["Livermore 价格预警：1 项触发"]);
      expect(database.listAlerts().find((item) => item.title.startsWith("Livermore 价格预警"))?.body).toContain("下跌触及预警价 11.00");
      expect(database.listPositions()[0]?.alertBelowFiredAt).toBe("2026-07-24T02:30:00.000Z");

      await runPortfolioRiskCheck({
        config, database, telemetry, reportDirectory: directory, force: true,
        now: new Date("2026-07-24T04:30:00.000Z"),
        queryMainFundFlow,
        runAgent: async () => quote(11.4),
      });
      expect(database.listPositions()[0]?.alertBelowFiredAt).toBeNull();
      await runPortfolioRiskCheck({
        config, database, telemetry, reportDirectory: directory, force: true,
        now: new Date("2026-07-24T05:30:00.000Z"),
        queryMainFundFlow,
        runAgent: async () => quote(10.9),
      });
      expect(database.listAlerts().filter((item) => item.title.startsWith("Livermore 价格预警"))).toHaveLength(2);
    } finally {
      await telemetry.shutdown();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
