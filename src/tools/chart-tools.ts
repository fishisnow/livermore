import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "@sinclair/typebox";
import type { AppConfig } from "../config.js";
import { toFutuSecurityCode } from "../market/normalized-market.js";
import { loadHoldingTrend, loadIndexTrend } from "../market/portfolio-trend.js";

export interface ChatChartBlock {
  id: string;
  type: "chart";
  kind: "line" | "bar";
  title: string;
  subtitle?: string;
  xKey: string;
  series: Array<{ key: string; label: string }>;
  rows: Array<Record<string, string | number | null>>;
}

export type ChatOutputBlock = ChatChartBlock | { type: "markdown"; text: string };

export const proactiveChartInstructions = "如果图表能帮助读者更快看懂内容，即使没有明确的画图要求，也主动调用 render_chat_chart。使用用户提供或工具取得的数据，保留缺失值。";
export const reportChartMarkerPattern = /^ {0,3}<!-- livermore-chart:([0-9a-f-]{36}) -->[\t ]*\r?$/gm;

const renderToolName = "render_chat_chart";
const chartKeyPattern = "^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$";
const chartText = Type.String({ minLength: 1, maxLength: 120 });
const chartParameters = Type.Object({
  kind: Type.Union([Type.Literal("line"), Type.Literal("bar")]),
  title: Type.String({ minLength: 1, maxLength: 120, description: "Describe what the chart measures." }),
  subtitle: Type.Optional(Type.String({ maxLength: 200, description: "Units, source, or a shared baseline when needed to interpret the chart." })),
  xKey: Type.String({ pattern: chartKeyPattern }),
  series: Type.Array(Type.Object({
    key: Type.String({ pattern: chartKeyPattern, description: "Reuse the same key for the same series across charts to keep its color consistent." }),
    label: chartText,
  }), { minItems: 1, maxItems: 8 }),
  rows: Type.Array(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Null()])), {
    minItems: 1,
    maxItems: 366,
    description: "Rows in display order, aligned across series by xKey. Each row contains the category/date under xKey and finite numbers under the series keys. Use null for missing values.",
  }),
});

export function createRenderChatChartTool(surface: "chat" | "report" = "chat"): AgentTool<typeof chartParameters, { chart: ChatChartBlock }> {
  return {
    name: renderToolName,
    label: surface === "report" ? "Render chart in research report" : "Render chart in chat",
    description: surface === "report"
      ? "Create a chart using the available research data. Put the returned marker on its own line in the final Markdown at the desired chart position."
      : "Insert a chart at the current point in the reply using data provided by the user or retrieved by tools. The chart is displayed inline alongside reply text.",
    parameters: chartParameters,
    async execute(_id, rawParams) {
      const params = rawParams as Static<typeof chartParameters>;
      const title = params.title.trim();
      const subtitle = params.subtitle?.trim();
      const series = params.series.map(({ key, label }) => ({ key, label: label.trim() }));
      const keys = new Set([params.xKey, ...series.map(({ key }) => key)]);
      if (!title || series.some(({ label }) => !label)) throw new Error("Chart title and series labels must be non-empty.");
      if (keys.size !== series.length + 1) throw new Error("Chart axis and series keys must be distinct.");

      const categories = new Set<string>();
      let hasValues = false;
      const rows = params.rows.map((row, index) => {
        const xValue = Object.hasOwn(row, params.xKey) ? row[params.xKey] : undefined;
        const category = typeof xValue === "string" ? xValue.trim() : String(xValue ?? "");
        if (!category || category.length > 100 || (typeof xValue === "number" && !Number.isFinite(xValue))) {
          throw new Error(`Invalid chart category in row ${index + 1}.`);
        }
        if (categories.has(category)) throw new Error(`Duplicate chart category in row ${index + 1}.`);
        categories.add(category);
        const values = series.map(({ key }) => {
          const value = Object.hasOwn(row, key) ? row[key] : null;
          if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
            throw new Error(`Chart value for ${key} in row ${index + 1} must be a finite number or null.`);
          }
          if (value !== null) hasValues = true;
          return [key, value] as const;
        });
        return Object.fromEntries([[params.xKey, category], ...values]);
      });
      if (!hasValues) throw new Error("Chart requires at least one numeric value.");

      const chart: ChatChartBlock = {
        id: randomUUID(), type: "chart", kind: params.kind, title,
        ...(subtitle ? { subtitle } : {}),
        xKey: params.xKey, series, rows,
      };
      return {
        content: [{
          type: "text",
          text: surface === "report"
            ? `Chart ready for the report: ${title}\nPlace this marker on its own line in the final Markdown:\n\n<!-- livermore-chart:${chart.id} -->`
            : `Chart added to the reply: ${title}`,
        }],
        details: { chart },
      };
    },
  };
}

export function chartFromToolResult(message: unknown): ChatChartBlock | undefined {
  if (!message || typeof message !== "object") return;
  const result = message as { role?: unknown; toolName?: unknown; isError?: unknown; details?: unknown };
  if (result.role !== "toolResult" || result.toolName !== renderToolName || result.isError !== false) return;
  // The render tool validates the chart before this result enters the transcript.
  const details = result.details as { chart?: ChatChartBlock } | undefined;
  if (details?.chart?.type === "chart") return details.chart;
}

const historyParameters = Type.Object({
  symbols: Type.Array(Type.String({ minLength: 2, maxLength: 30 }), { minItems: 1, maxItems: 6 }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 120, description: "Number of recent daily bars per instrument. Defaults to 30." })),
});

export function createChatMarketHistoryTool(config: AppConfig): AgentTool<typeof historyParameters> {
  return {
    name: "query_market_daily_history",
    label: "Query daily market history",
    description: "Return recent dated daily K-line closes for supported indices and Shanghai, Shenzhen and Hong Kong securities using Livermore's market chart data sources. Use US..SPX for the S&P 500 and US..IXIC for the Nasdaq Composite. Pass exchange-qualified codes such as SH.000001 and HK.00700. Each instrument reports its own source and any error.",
    parameters: historyParameters,
    async execute(_id, rawParams) {
      const { symbols, limit = 30 } = rawParams as Static<typeof historyParameters>;
      const codes = [...new Set(symbols.map((symbol) => toFutuSecurityCode(symbol) ?? symbol.trim().toUpperCase()))];
      const history = await Promise.all(codes.map(async (symbol) => {
        try {
          const trend = await loadIndexTrend(config, symbol, "1d") ?? await loadHoldingTrend(config, symbol, "1d");
          const source = symbol === "US..SPX" || symbol === "US..IXIC" ? "Yahoo Finance" : "Futu";
          const start = Math.max(0, trend.dates.length - limit);
          const rows = trend.dates.slice(start).map((date, index) => ({ date, close: trend.candles[start + index]?.[1] ?? null }));
          if (!rows.some(({ close }) => close !== null)) throw new Error("暂无日 K 线收盘数据。");
          return { symbol, source, rows };
        } catch (error) {
          return { symbol, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      return { content: [{ type: "text", text: JSON.stringify(history) }], details: {} };
    },
  };
}
