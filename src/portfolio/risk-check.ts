import { createMcpAgentTools } from "../mcp/agent-tools.js";
import { createPoliticalRiskTools, politicalRiskInstructions } from "../political-risk/tools.js";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@opentelemetry/api";
import { createInvestmentAgent } from "../agent/create-investment-agent.js";
import type { AppConfig } from "../config.js";
import { portfolioAtrStop } from "../market/atr.js";
import { queryFutuMarket, type FutuMarketResult } from "../market/futu-client.js";
import {
  queryEastmoneyMainFundFlow,
  type EastmoneyFundFlowResult,
} from "../market/eastmoney-fund-flow.js";
import {
  findNormalizedQuote,
  isMainlandSecurity,
  normalizeSecurityCode,
  type NormalizedMarketQuote,
} from "../market/normalized-market.js";
import { normalizePortfolioMarketData } from "../market/portfolio-market-normalizer.js";
import { MessageCenter } from "../notifications/message-center.js";
import { observeAgent, Telemetry } from "../observability/telemetry.js";
import { databasePath, reportsDirectory } from "../project-paths.js";
import {
  InvestmentDatabase,
  type PortfolioPosition,
  type PositionRiskCheckInput,
  type RunUsage,
} from "../storage/database.js";
import { createRuntimeTools } from "../tools/runtime-tools.js";
import { getTaskSettings } from "../tasks/task-settings.js";
import { evaluatePriceAlerts } from "./price-alert.js";

type Severity = "normal" | "warning" | "critical";

export interface PortfolioRiskResult {
  runId: string;
  traceId: string | undefined;
  reportPath: string;
  checked: number;
  warningCount: number;
  criticalCount: number;
  alertCount: number;
}

export interface PortfolioRiskOptions {
  config: AppConfig;
  now?: Date;
  force?: boolean;
  scheduledSlot?: string;
  database?: InvestmentDatabase;
  telemetry?: Telemetry;
  reportDirectory?: string;
  explainRisk?: typeof runPortfolioAgent;
  queryMarket?: typeof queryFutuMarket;
  runAgent?: (input: PortfolioAgentInput) => Promise<PortfolioAgentResult>;
  /** 巡检自己查询 A 股主力净流入。测试可替换，避免访问东方财富。 */
  queryMainFundFlow?: (symbols: string[]) => Promise<EastmoneyFundFlowResult>;
}

export interface PortfolioAgentInput {
  snapshot?: unknown;
  taskPrompt?: string;
  config: AppConfig;
  database: InvestmentDatabase;
  telemetry: Telemetry;
  parentContext: Context;
  positions: PortfolioPosition[];
  localDate: string;
  localTime: string;
}

export interface PortfolioAgentResult {
  analysis: string;
  futuResults: FutuMarketResult[];
  fundFlowResults: EastmoneyFundFlowResult[];
  usage: RunUsage;
  skillReadCount: number;
  futuQueryCount: number;
  newsQueryCount: number;
  fundFlowQueryCount: number;
}

interface AssessedPosition {
  position: PortfolioPosition;
  name: string;
  currentPrice?: number;
  pnlPct?: number;
  dayChangePct?: number;
  mainNetInflow?: number;
  rsi?: number;
  macd?: number;
  severity: Severity;
  signals: string[];
  quoteDay?: string;
  rawData: unknown;
  checkId: string;
  shouldAlert: boolean;
}

const zeroUsage = (costCurrency: string): RunUsage => ({
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
  cacheWriteTokens: 0, reasoningTokens: 0, cost: 0, costCurrency,
});

export async function runPortfolioRiskCheck(options: PortfolioRiskOptions): Promise<PortfolioRiskResult> {
  const now = options.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new Error("Invalid portfolio risk-check time.");
  const database = options.database ?? new InvestmentDatabase(databasePath);
  const ownsDatabase = !options.database;
  const settings = getTaskSettings(database, "portfolio-risk-check", options.config.timezone);
  options = { ...options, config: { ...options.config, timezone: settings.timezone } };
  const telemetry = options.telemetry ?? Telemetry.create(options.config);
  const ownsTelemetry = !options.telemetry;
  const messageCenter = new MessageCenter(options.config, database);
  const localDate = localPart(now, options.config.timezone, "date");
  const localTime = localPart(now, options.config.timezone, "time");
  const slot = `${localTime.slice(0, 2)}00`;
  const runId = database.startRun({
    task: "portfolio-risk-check",
    mode: "hourly",
    scheduledAt: now.toISOString(),
    idempotencyKey: options.scheduledSlot ?? `portfolio-risk-check:${localDate}:${slot}`,
    ...(options.force === undefined ? {} : { force: options.force }),
  });
  let locked = false;

  try {
    locked = database.acquireTaskLock("portfolio-risk-check", runId, 20 * 60_000);
    if (!locked) throw new Error("Portfolio risk check is already running.");
    return await telemetry.withSpan("portfolio.risk_check", {
      "openinference.span.kind": "CHAIN",
      "livermore.run.id": runId,
      "livermore.task": "portfolio-risk-check",
      "livermore.task.config_revision": settings.revision,
    }, async (rootSpan, rootContext) => {
      const spanContext = rootSpan.spanContext();
      const traceId = spanContext.traceId !== "00000000000000000000000000000000"
        ? spanContext.traceId
        : undefined;
      if (traceId) database.setTraceId(runId, traceId);

      const positions = database.listPositions();
      rootSpan.setAttribute("livermore.portfolio.position_count", positions.length);
      const agentInput = {
        config: options.config, database, telemetry, parentContext: rootContext,
        positions, localDate, localTime, taskPrompt: settings.prompt,
      };
      const agentResult: PortfolioAgentResult = positions.length && options.runAgent
        ? await options.runAgent(agentInput)
        : {
          analysis: positions.length ? "" : "当前没有持仓，本轮未调用行情 Skill 或模型。",
          futuResults: await collectQuotes(options.config, positions.map(p => p.symbol), options.queryMarket),
          fundFlowResults: [], usage: zeroUsage(options.config.modelCostCurrency),
          skillReadCount: 0, futuQueryCount: 0, newsQueryCount: 0, fundFlowQueryCount: 0,
        };
      const rawFutuRowCount = agentResult.futuResults
        .reduce((count, result) => count + result.rows.length, 0);
      const inspectedFundFlow = await inspectMainlandFundFlow(positions, options.queryMainFundFlow ?? queryEastmoneyMainFundFlow);
      const fundFlowResults = [
        ...agentResult.fundFlowResults,
        ...(inspectedFundFlow ? [inspectedFundFlow] : []),
      ];
      const rawFundFlowRowCount = fundFlowResults
        .reduce((count, result) => count + result.rows.length, 0);
      const marketQuotes = await telemetry.withSpan("market.normalize", {
        "openinference.span.kind": "CHAIN",
        "livermore.futu.raw_row_count": rawFutuRowCount,
        "livermore.eastmoney.fund_flow_raw_row_count": rawFundFlowRowCount,
      }, async (span) => {
        const normalized = normalizePortfolioMarketData(
          agentResult.futuResults,
          fundFlowResults,
        );
        span.setAttribute("livermore.market.normalized_quote_count", normalized.length);
        return normalized;
      });
      rootSpan.setAttribute("livermore.market.normalized_quote_count", marketQuotes.length);
      const fundFlowUnavailable = positions.some((position) => (
        isMainlandSecurity(position.symbol) && !hasMainFundFlow(marketQuotes, position.symbol)
      ));
      rootSpan.setAttribute("livermore.eastmoney.fund_flow_unavailable", fundFlowUnavailable);
      const atrStopMultiplier = database.getAtrStopMultiplier();
      const assessed: AssessedPosition[] = [];
      for (const position of positions) {
        assessed.push(await telemetry.withSpan("portfolio.position_check", {
          "openinference.span.kind": "CHAIN",
          "livermore.position.id": position.id,
          "livermore.position.symbol": position.symbol,
        }, async (span) => {
          const value = assessPosition(position, marketQuotes);
          const quoteDay = findNormalizedQuote(marketQuotes, position.symbol)?.evidence
            .find(e => e.source === "futuapi")?.row.asOf;
          if (typeof quoteDay === "string") value.quoteDay = quoteDay.slice(0, 10);
          const atrStop = atrStopForAssessment(value, atrStopMultiplier);
          if (atrStop) database.updatePositionAtrStop(position.id, atrStop.atr, atrStop.atrStopLoss);
          span.setAttributes({
            "livermore.risk.severity": value.severity,
            "livermore.risk.signal_count": value.signals.length,
            ...(value.pnlPct === undefined ? {} : { "livermore.position.pnl_pct": value.pnlPct }),
            ...(value.dayChangePct === undefined ? {} : { "livermore.position.day_change_pct": value.dayChangePct }),
            ...(atrStop ? { "livermore.position.atr_stop_loss": atrStop.atrStopLoss } : {}),
          });
          const saved = database.savePositionRiskCheck({
            runId,
            positionId: position.id,
            checkedAt: now.toISOString(),
            name: value.name,
            ...(value.currentPrice === undefined ? {} : { currentPrice: value.currentPrice }),
            ...(value.pnlPct === undefined ? {} : { pnlPct: value.pnlPct }),
            ...(value.dayChangePct === undefined ? {} : { dayChangePct: value.dayChangePct }),
            ...(value.mainNetInflow === undefined ? {} : { mainNetInflow: value.mainNetInflow }),
            ...(atrStop ? { atr: atrStop.atr, atrStopLoss: atrStop.atrStopLoss } : {}),
            severity: value.severity,
            signals: value.signals,
            rawData: value.rawData,
          });
          return {
            ...value,
            position: { ...position, atr: atrStop?.atr ?? null, atrStopLoss: atrStop?.atrStopLoss ?? null },
            checkId: saved.id,
            shouldAlert: shouldSendAlert(value.severity, saved.previousSeverity, saved.lastAlertedAt, now),
          };
        }));
      }

      const warningCount = assessed.filter((item) => item.severity === "warning").length;
      const criticalCount = assessed.filter((item) => item.severity === "critical").length;
      const alerts = assessed.filter((item) => item.shouldAlert);
      // 历史行情可复盘，但不能触发或重新布防实时价格预警。
      const priceAlerts = collectPriceAlerts(assessed.filter(item =>
        options.runAgent || item.quoteDay === localDate), now);
      let degraded = false;

      if (priceAlerts.lines.length > 0) {
        await telemetry.withSpan("portfolio.price_alert", {
          "openinference.span.kind": "TOOL",
          "livermore.price_alert.count": priceAlerts.lines.length,
        }, async () => {
          const checkedAt = new Intl.DateTimeFormat("zh-CN", {
            timeZone: options.config.timezone,
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          }).format(now);
          await messageCenter.publish({
            runId,
            severity: "warning",
            title: `Livermore 价格预警：${priceAlerts.lines.length} 项触发`,
            body: [
              `检查时间：${checkedAt}`,
              ...priceAlerts.lines,
              "价格回到预警区间内后会重新布防。以上内容仅供研究参考，不构成投资建议，也不会触发交易。",
            ].join("\n"),
          });
        });
      }
      for (const update of priceAlerts.updates) {
        database.setPriceAlertFired(update.positionId, update.side, update.firedAt);
      }

      if (positions.length && !options.runAgent) {
        try {
          const snapshot = assessed.map(item => {
            const { position, currentPrice, mainNetInflow } = item;
            const value = currentPrice == null ? null : currentPrice * position.quantity;
            const cost = position.costBasis * position.quantity;
            return {
              symbol: position.symbol, name: item.name, quoteDay: item.quoteDay,
              currentPrice, rsi: item.rsi, macd: item.macd, pnlPct: item.pnlPct, dayChangePct: item.dayChangePct,
              severity: item.severity, signals: item.signals,
              previousPriced: database.previousPricedRisk(position.id, now.toISOString()),
              marketValue: value, cost, unrealizedPnl: value == null ? null : value - cost,
              mainNetInflowWan: mainNetInflow == null ? null : mainNetInflow / 10_000,
              atrAmount: position.atr == null ? null : position.atr * position.quantity,
              atrPct: currentPrice && position.atr != null ? 100 * position.atr / currentPrice : null,
            };
          });
          const result = await telemetry.withSpan("agent.run", { "openinference.span.kind": "AGENT" },
            (_, parentContext) => (options.explainRisk ?? runPortfolioAgent)({ ...agentInput, parentContext, snapshot }));
          agentResult.analysis = result.analysis;
          agentResult.usage = result.usage;
        } catch (error) {
          console.warn("风险解读不可用，保留规则复核", error);
          degraded = true;
          agentResult.analysis = fallbackRiskSummary(assessed);
        }
      }
      const report = buildReport(
        localDate,
        localTime,
        assessed,
        agentResult.analysis,
        fundFlowUnavailable,
      );
      const reportPath = await persistReport(
        runId,
        localDate,
        localTime,
        report,
        database,
        options.reportDirectory ?? reportsDirectory,
      );
      if (positions.length > 0) {
        await telemetry.withSpan("portfolio.summary_delivery", {
          "openinference.span.kind": "TOOL",
          "livermore.portfolio.position_count": positions.length,
          "livermore.portfolio.critical_count": criticalCount,
          "livermore.portfolio.warning_count": warningCount,
        }, async () => {
          await messageCenter.publish({
            runId,
            severity: criticalCount > 0 ? "critical" : warningCount > 0 ? "warning" : "info",
            title: `Livermore 持仓巡检：严重 ${criticalCount} 项 / 警告 ${warningCount} 项`,
            body: buildAlertBody(
              assessed,
              now,
              options.config.timezone,
              agentResult.analysis,
            ),
          });
        });
      }

      if (alerts.length > 0) {
        await telemetry.withSpan("portfolio.alert", {
          "openinference.span.kind": "TOOL",
          "livermore.alert.position_count": alerts.length,
        }, async () => {
          database.markPositionRiskAlerted(alerts.map((item) => item.checkId), now.toISOString());
        });
      }

      database.succeedRun({
        runId,
        reportPath,
        sourceCount: positions.length,
        warningCount: warningCount + criticalCount + Number(degraded),
        usage: agentResult.usage,
      });
      return {
        runId,
        traceId,
        reportPath,
        checked: positions.length,
        warningCount,
        criticalCount,
        alertCount: alerts.length,
      };
    });
  } catch (error) {
    database.failRun(runId, error);
    await messageCenter.publish({
      runId,
      severity: "critical",
      title: "Livermore 持仓巡检失败",
      body: `运行 ID：${runId}\n错误：${error instanceof Error ? error.message : String(error)}`,
    }).catch(() => undefined);
    throw error;
  } finally {
    if (locked) database.releaseTaskLock("portfolio-risk-check", runId);
    await telemetry.forceFlush();
    if (ownsTelemetry) await telemetry.shutdown();
    if (ownsDatabase) database.close();
  }
}

function assessPosition(
  position: PortfolioPosition,
  quotes: NormalizedMarketQuote[],
): Omit<AssessedPosition, "position" | "checkId" | "shouldAlert"> {
  const quote = findNormalizedQuote(quotes, position.symbol);
  if (!quote) {
    return {
      name: position.symbol,
      severity: "warning",
      signals: ["行情缺失，重试后仍无有效价格"],
      rawData: {
        requestedSymbol: position.symbol,
        normalizedQuotes: quotes.map((item) => item.symbol),
      },
    };
  }
  const { currentPrice, dayChangePct, mainNetInflow, rsi, macd } = quote;
  const name = quote.name ?? position.symbol;
  const pnlPct = currentPrice === undefined
    ? undefined
    : roundPercentage(((currentPrice - position.costBasis) / position.costBasis) * 100);
  const risk = evaluateRisk({
    ...(currentPrice === undefined ? {} : { currentPrice }),
    ...(pnlPct === undefined ? {} : { pnlPct }),
    ...(dayChangePct === undefined ? {} : { dayChangePct }),
    ...(mainNetInflow === undefined ? {} : { mainNetInflow }),
    ...(rsi === undefined ? {} : { rsi }),
  });
  return {
    name,
    ...(currentPrice === undefined ? {} : { currentPrice }),
    ...(pnlPct === undefined ? {} : { pnlPct }),
    ...(dayChangePct === undefined ? {} : { dayChangePct }),
    ...(mainNetInflow === undefined ? {} : { mainNetInflow }),
    ...(rsi === undefined ? {} : { rsi }),
    ...(macd === undefined ? {} : { macd }),
    severity: risk.severity,
    signals: risk.signals,
    rawData: quote,
  };
}

async function runPortfolioAgent(input: PortfolioAgentInput) {
  const tools = createRuntimeTools(input.config, input.database)
    .filter(tool => ["list_available_skills", "read_skill", "query_futu_news", "query_futu_market",
      "query_a_share_main_fund_flow", "query_hk_southbound_flow", "run_futu_cli", "fetch_futu_skill_content"].includes(tool.name));
  const agent = await createInvestmentAgent(input.config, {
    tools: [...tools, ...createMcpAgentTools(input.database.listMcpServers(), { database: input.database, config: input.config }), ...createPoliticalRiskTools(input.database, "portfolio")],
    includeReportTool: false,
    systemPromptAppend: (input.taskPrompt ?? getTaskSettings(input.database, "portfolio-risk-check", input.config.timezone).prompt) + "\n\n" + politicalRiskInstructions,
  });
  const prompt = buildAgentPrompt(input.positions, input.localDate, input.localTime, input.config.timezone) + "\n系统复核快照：" + JSON.stringify(input.snapshot);
  const observation = observeAgent(agent, input.telemetry, input.parentContext);
  const timer = setTimeout(() => agent.abort(), 600_000);
  try {
    await agent.prompt(prompt);
  } finally {
    clearTimeout(timer);
    observation.unsubscribe();
  }
  const analysis = finalAssistantText(agent.state.messages);
  if (agent.state.errorMessage) throw new Error(agent.state.errorMessage);
  if (!analysis.trim()) throw new Error("风险解读为空");
  return { analysis, usage: observation.usage };
}

export async function collectQuotes(config: AppConfig, symbols: string[], query = queryFutuMarket) {
  const rows: FutuMarketResult["rows"] = [];
  for (let i = 0; i < symbols.length; i += 50) {
    let pending = symbols.slice(i, i + 50);
    for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
      try {
        const result = await query(config, pending);
        for (const row of result.rows) {
          if (!pending.includes(row.requestedSymbol) || !(Number(row.currentPrice) > 0)) continue;
          rows.push(row);
          pending = pending.filter(symbol => symbol !== row.requestedSymbol);
        }
      } catch (error) { console.warn("行情采集失败", error); }
    }
    if (pending.length) console.warn("缺少有效行情", pending);
  }
  return [{ source: "futuapi", rows } satisfies FutuMarketResult];
}

function finalAssistantText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    return content.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const value = item as { type?: unknown; text?: unknown };
      return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
    }).join("\n").trim();
  }
  return "";
}

export function buildAgentPrompt(
  positions: PortfolioPosition[],
  date: string,
  time: string,
  timezone: string,
): string {
  return `执行 Livermore 持仓风险巡检。

检查时间：${date} ${time.slice(0, 2)}:${time.slice(2)}
时区：${timezone}

本地持仓：
${JSON.stringify(positions.map((position) => ({
    symbol: position.symbol,
    quantity: position.quantity,
    purchasedAt: position.purchasedAt,
    costBasis: position.costBasis,
    costBasisAdjusted: true,
  })), null, 2)}

重要口径：上述 costBasis 均为用户维护的复权后单位成本，可直接与最新价比较；不得再询问或推测成本价是否复权。

请按本次配置的任务模板分析。`;
}

async function inspectMainlandFundFlow(
  positions: PortfolioPosition[],
  query: (symbols: string[]) => Promise<EastmoneyFundFlowResult>,
): Promise<EastmoneyFundFlowResult | undefined> {
  const symbols = [...new Set(positions
    .map((position) => normalizeSecurityCode(position.symbol))
    .filter((symbol): symbol is string => symbol !== undefined && isMainlandSecurity(symbol)))];
  if (symbols.length === 0) return undefined;
  try {
    return await query(symbols);
  } catch (error) {
    return {
      source: "eastmoney",
      query: symbols.join(","),
      endpoint: "https://push2.eastmoney.com/api/qt/ulist.np/get",
      success: false,
      message: error instanceof Error ? error.message : String(error),
      rows: [],
    };
  }
}

function hasMainFundFlow(quotes: NormalizedMarketQuote[], symbol: string): boolean {
  return findNormalizedQuote(quotes, symbol)?.mainNetInflow !== undefined;
}

function atrStopForAssessment(
  value: { currentPrice?: number; rawData: unknown },
  multiplier: number,
): { atr: number; atrStopLoss: number } | null {
  if (!value.rawData || typeof value.rawData !== "object" || !("atr" in value.rawData)) return null;
  const atr = (value.rawData as { atr?: unknown }).atr;
  if (typeof atr !== "number" || value.currentPrice === undefined) return null;
  const stop = portfolioAtrStop(value.currentPrice, atr, multiplier);
  if (stop === null) return null;
  return { atr, atrStopLoss: Math.round((stop + Number.EPSILON) * 1_000_000) / 1_000_000 };
}

export function evaluateRisk(input: {
  currentPrice?: number;
  pnlPct?: number;
  dayChangePct?: number;
  mainNetInflow?: number;
  rsi?: number;
}): { severity: Severity; signals: string[] } {
  const signals: string[] = [];
  let severity: Severity = "normal";
  const raise = (next: Severity, message: string) => {
    signals.push(message);
    if (severityRank(next) > severityRank(severity)) severity = next;
  };
  if (input.currentPrice === undefined) raise("warning", "缺少最新价，无法计算持仓盈亏");
  if (input.pnlPct !== undefined && input.pnlPct <= -10) raise("critical", `持仓亏损 ${formatPct(input.pnlPct)}，达到 10% 风险线`);
  else if (input.pnlPct !== undefined && input.pnlPct <= -5) raise("warning", `持仓亏损 ${formatPct(input.pnlPct)}，达到 5% 观察线`);
  if (input.dayChangePct !== undefined && input.dayChangePct <= -7) raise("critical", `当日下跌 ${formatPct(input.dayChangePct)}，接近极端波动`);
  else if (input.dayChangePct !== undefined && input.dayChangePct <= -4) raise("warning", `当日下跌 ${formatPct(input.dayChangePct)}，波动显著`);
  if (input.mainNetInflow !== undefined && input.mainNetInflow < 0 && (input.dayChangePct ?? 0) < 0) {
    raise("warning", "股价下跌且主力资金净流出");
  }
  if (input.rsi !== undefined && input.rsi >= 80) raise("warning", `RSI ${input.rsi.toFixed(1)}，存在短期过热风险`);
  if (signals.length === 0) signals.push("未触发预设价格、盈亏、资金或技术风险线");
  return { severity, signals };
}

function collectPriceAlerts(items: AssessedPosition[], now: Date): {
  lines: string[];
  updates: Array<{ positionId: string; side: "above" | "below"; firedAt: string | null }>;
} {
  const lines: string[] = [];
  const updates: Array<{ positionId: string; side: "above" | "below"; firedAt: string | null }> = [];
  for (const item of items) {
    for (const decision of evaluatePriceAlerts(item.position, item.currentPrice)) {
      updates.push({
        positionId: item.position.id,
        side: decision.side,
        firedAt: decision.action === "fire" ? now.toISOString() : null,
      });
      if (decision.action === "fire" && item.currentPrice !== undefined) {
        const direction = decision.side === "above" ? "上涨触及" : "下跌触及";
        lines.push(`${item.name}（${item.position.symbol}）最新价 ${formatMoney(item.currentPrice)} 已${direction}预警价 ${formatMoney(decision.threshold)}。`);
      }
    }
  }
  return { lines, updates };
}

function shouldSendAlert(
  current: Severity,
  previous: Severity | null,
  lastAlertedAt: string | null,
  now: Date,
): boolean {
  if (current === "normal") return false;
  if (!previous || severityRank(current) > severityRank(previous)) return true;
  if (!lastAlertedAt) return true;
  return now.getTime() - new Date(lastAlertedAt).getTime() >= 4 * 60 * 60_000;
}

function severityRank(value: Severity): number {
  return ({ normal: 0, warning: 1, critical: 2 })[value];
}

async function persistReport(
  runId: string,
  date: string,
  time: string,
  report: string,
  database: InvestmentDatabase,
  directory: string,
): Promise<string> {
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, `${date}-${time}-portfolio-risk-check-${runId.slice(0, 8)}.md`);
  await writeFile(target, `${report.trim()}\n`, "utf8");
  database.saveReport(runId, target, createHash("sha256").update(report).digest("hex"));
  return target;
}

function buildReport(
  date: string,
  time: string,
  items: AssessedPosition[],
  agentAnalysis: string,
  fundFlowUnavailable: boolean,
): string {
  const rows = items.map((item) => [
    item.position.symbol,
    item.name,
    item.quoteDay ?? "未注明",
    formatNumber(item.position.quantity),
    formatMoney(item.position.costBasis),
    item.currentPrice === undefined ? "—" : formatMoney(item.currentPrice),
    item.position.atrStopLoss == null ? "—" : formatMoney(item.position.atrStopLoss),
    item.position.atr == null ? "—" : formatMoney(item.position.atr * item.position.quantity),
    item.pnlPct === undefined ? "—" : formatPct(item.pnlPct),
    item.dayChangePct === undefined ? "—" : formatPct(item.dayChangePct),
    item.rsi === undefined ? "—" : item.rsi.toFixed(2),
    item.macd === undefined ? "—" : item.macd.toFixed(4),
    item.mainNetInflow === undefined ? "—" : formatCapital(item.mainNetInflow),
    severityLabel(item.severity),
    item.signals.join("；"),
  ].map(escapeCell).join(" | "));
  return `# Livermore 持仓风险巡检

检查时间：${date} ${time.slice(0, 2)}:${time.slice(2)}

数据来源：最新价、当日涨跌、RSI、MACD 来自 Futu OpenAPI；A 股主力净流入来自东方财富数据中心（data.eastmoney.com 资金流向）${fundFlowUnavailable ? "（本次查询失败，主力资金字段暂缺）" : ""}。行情可能存在延迟，请以交易所及券商数据为准。

## Agent 辅助研判

${agentAnalysis}

## 确定性风险复核

| 股票代码 | 名称 | 行情日 | 持仓数量 | 成本 | 最新价 | ATR止损 | 1 ATR 金额（原币） | 持仓盈亏 | 当日涨跌 | RSI | MACD | A股主力净流入 | 风险 | 信号 |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
${rows.length > 0 ? rows.map((row) => `| ${row} |`).join("\n") : "| — | — | — | — | — | — | — | — | — | — | — | — | — | 正常 | 当前没有持仓 |"}

以上内容仅供研究参考，不构成投资建议。`;
}

function buildAlertBody(
  items: AssessedPosition[],
  now: Date,
  timezone: string,
  agentAnalysis: string,
): string {
  const checkedAt = new Intl.DateTimeFormat("zh-CN", {
    timeZone: timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(now);
  const document = agentAnalysis.trim() || fallbackRiskSummary(items);
  const disclaimer = "以上内容仅供研究参考，不构成投资建议。";
  return [
    `检查时间：${checkedAt}`,
    document.includes(disclaimer) ? document : `${document}\n\n${disclaimer}`,
  ].join("\n\n");
}

function fallbackRiskSummary(items: AssessedPosition[]): string {
  const rows = [...items]
    .sort((left, right) => severityRank(right.severity) - severityRank(left.severity))
    .map((item) => [
      item.severity === "critical" ? "P0" : item.severity === "warning" ? "P1" : "P2",
      item.position.symbol,
      item.name,
      item.signals.join("；"),
    ].map(escapeCell).join(" | "));
  return [
    "### 简明总结",
    "本轮模型解读不可用，以下为系统规则复核结果。",
    "",
    "### 风险优先级",
    "| 优先级 | 代码 | 标的 | 核心风险 |",
    "|---|---|---|---|",
    ...rows.map((row) => `| ${row} |`),
  ].join("\n");
}

function localPart(date: Date, timezone: string, kind: "date" | "time"): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: kind === "date" ? "numeric" : undefined,
    month: kind === "date" ? "2-digit" : undefined,
    day: kind === "date" ? "2-digit" : undefined,
    hour: kind === "time" ? "2-digit" : undefined,
    minute: kind === "time" ? "2-digit" : undefined,
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return kind === "date"
    ? `${get("year")}-${get("month")}-${get("day")}`
    : `${get("hour") === "24" ? "00" : get("hour")}${get("minute")}`;
}

function formatPct(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function roundPercentage(value: number): number {
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

function formatMoney(value: number): string {
  return value.toFixed(2);
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function formatCapital(value: number): string {
  const absolute = Math.abs(value);
  if (absolute >= 100_000_000) return `${(value / 100_000_000).toFixed(2)}亿`;
  if (absolute >= 10_000) return `${(value / 10_000).toFixed(2)}万`;
  return value.toFixed(2);
}

function severityLabel(value: Severity): string {
  return ({ normal: "正常", warning: "警告", critical: "严重" })[value];
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}
