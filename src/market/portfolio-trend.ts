import type { AppConfig } from "../config.js";
import type { PortfolioPosition } from "../storage/database.js";
import { queryEastmoneyIndexFundFlow } from "./eastmoney-fund-flow.js";
import { queryFutuHistoryKline, queryFutuRtData } from "./futu-client.js";
import { isMainlandSecurity, normalizeSecurityCode, toFutuSecurityCode } from "./normalized-market.js";
import { buildIntradayTrendChart, buildTrendChart, type Ma5Position, type TrendChartModel, type TrendDirection } from "./trend-bands.js";
import { queryUsIndexHistory } from "./us-index-history.js";

export const TREND_KTYPES = ["rt", "1d", "1w", "1M", "1Q", "1Y"] as const;
export type TrendKtype = (typeof TREND_KTYPES)[number];

type HoldingQuote = Pick<PortfolioPosition, "latestPrice" | "lastCheckedAt">;
type TrendReversal = "strong" | "weak";

export interface HoldingTrendSummary {
  symbol: string;
  direction: TrendDirection | null;
  reversal: TrendReversal | null;
  ma5Position: Ma5Position | null;
  intraday?: IntradaySpark | null;
  intradayNote?: string | null;
  error?: string;
}

export interface HoldingTrendChart extends TrendChartModel {
  symbol: string;
  futuCode: string;
  ktype: TrendKtype;
}

const cache = new Map<string, { at: number; chart: HoldingTrendChart }>();
const CACHE_TTL_MS = 10 * 60_000;

const MARKET_INDICES = [
  { symbol: "US..IXIC", name: "纳斯达克综合指数", market: "美股" },
  { symbol: "US..SPX", name: "标普500指数", market: "美股" },
  { symbol: "SH.000001", name: "上证指数", market: "A股" },
  { symbol: "SH.000300", name: "沪深300", market: "A股" },
  { symbol: "SH.000852", name: "中证1000", market: "A股" },
  { symbol: "SZ.399006", name: "创业板指数", market: "A股" },
  { symbol: "SH.000688", name: "科创50指数", market: "A股" },
  { symbol: "HK.800000", name: "恒生指数", market: "港股" },
  { symbol: "HK.800700", name: "恒生科技指数", market: "港股" },
  { symbol: "HK.800804", name: "恒生医疗保健指数", market: "港股" },
] as const;

export function isTrendKtype(value: string): value is TrendKtype {
  return (TREND_KTYPES as readonly string[]).includes(value);
}

export async function loadHoldingTrend(config: AppConfig, symbol: string, ktype: TrendKtype = "1d"): Promise<HoldingTrendChart> {
  const futuCode = toFutuSecurityCode(symbol);
  if (!futuCode) throw new Error("只支持沪深和港股持仓的趋势图。");
  return loadTrendChart(config, symbol, futuCode, ktype);
}

export async function loadIndexTrend(config: AppConfig, symbol: string, ktype: TrendKtype): Promise<HoldingTrendChart | undefined> {
  if (!MARKET_INDICES.some((index) => index.symbol === symbol)) return undefined;
  return loadTrendChart(config, symbol, symbol, ktype);
}

export interface IntradaySpark {
  prices: Array<number | null>;
  vwap: Array<number | null>;
  times?: string[];
  prevClose?: number | null;
}

export function trimIntradaySparkToTraded(
  prices: Array<number | null>,
  vwap: Array<number | null>,
  times?: string[],
): { prices: Array<number | null>; vwap: Array<number | null>; times?: string[] } {
  const start = prices.findIndex((price) => price != null);
  if (start < 0) return { prices: [], vwap: [], ...(times ? { times: [] } : {}) };
  let end = prices.length - 1;
  while (end > start && prices[end] == null) end -= 1;
  return {
    prices: prices.slice(start, end + 1),
    vwap: vwap.slice(start, end + 1),
    ...(times ? { times: times.slice(start, end + 1) } : {}),
  };
}

export function downsampleIntradaySpark(
  prices: Array<number | null>,
  vwap: Array<number | null>,
  maxPoints = 72,
  times?: string[],
): IntradaySpark {
  const sampleTimes = (index: number) => times?.[index];
  if (prices.length <= maxPoints) {
    return { prices, vwap, ...(times?.length ? { times: times.slice(0, prices.length) } : {}) };
  }
  const step = prices.length / maxPoints;
  const sampledPrices: Array<number | null> = [];
  const sampledVwap: Array<number | null> = [];
  const sampledTimes: string[] = [];
  for (let index = 0; index < maxPoints; index += 1) {
    const source = Math.min(prices.length - 1, Math.floor(index * step));
    sampledPrices.push(prices[source] ?? null);
    sampledVwap.push(vwap[source] ?? null);
    const time = sampleTimes(source);
    if (time) sampledTimes.push(time);
  }
  return { prices: sampledPrices, vwap: sampledVwap, ...(sampledTimes.length ? { times: sampledTimes } : {}) };
}

export async function loadMarketIndices(config: AppConfig, refresh = true) {
  const rows = await loadMarketIndicesCore(config, refresh);
  return attachMainlandIndexFundFlow(rows);
}

export async function loadMarketIndicesCore(config: AppConfig, refresh = false) {
  return mapPool([...MARKET_INDICES], 4, async (index) => {
    try {
      const chart = await loadTrendChart(config, index.symbol, index.symbol, "1d", refresh);
      const latest = chart.candles.at(-1)?.[1];
      if (latest === undefined) throw new Error("暂无日 K 线数据。");
      const previous = chart.candles.at(-2)?.[1];
      const rawTurnover = chart.turnovers.at(-1) ?? 0;
      return {
        ...index,
        date: chart.dates.at(-1),
        latest,
        dayChangePct: previous === undefined ? null : (latest - previous) / previous * 100,
        direction: chart.direction,
        reversal: holdingTrendReversal(chart),
        ma5Position: chart.ma5Position,
        turnover: rawTurnover > 0 ? rawTurnover : null,
        mainNetInflow: null as number | null,
      };
    } catch (error) {
      return {
        ...index,
        error: error instanceof Error ? error.message : String(error),
        turnover: null as number | null,
        mainNetInflow: null as number | null,
      };
    }
  });
}

export async function loadMarketIndexIntraday(config: AppConfig) {
  return mapPool([...MARKET_INDICES], 3, async (index) => {
    if (index.symbol.startsWith("US..")) {
      return { symbol: index.symbol, intraday: null, intradayNote: "暂无分时" as const };
    }
    const { intraday, intradayNote } = await loadIntradaySparkForSymbol(config, index.symbol, index.symbol, false);
    return { symbol: index.symbol, intraday, intradayNote };
  });
}

const indexFundFlowCache = new Map<string, { date: string; value: number }>();

function marketFlowDateKey(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export async function loadMarketIndexFundFlows(
  config?: Pick<AppConfig, "timezone">,
): Promise<Array<{ symbol: string; mainNetInflow: number | null; stale?: boolean }>> {
  const dateKey = marketFlowDateKey(config?.timezone ?? "Asia/Shanghai");
  const pairs = MARKET_INDICES.flatMap((index) => {
    const mainland = mainlandSymbolFromFutuIndex(index.symbol);
    return mainland ? [{ futu: index.symbol, mainland }] as const : [];
  });
  if (pairs.length === 0) return [];
  const mainlandSymbols = pairs.map((item) => item.mainland);
  const result = await queryEastmoneyIndexFundFlow(mainlandSymbols);
  const byMainland = new Map(result.rows.map((row) => [row.symbol, row.mainNetInflow ?? null]));
  return pairs.map(({ futu, mainland }) => {
    const fresh = byMainland.get(mainland);
    if (fresh != null && Number.isFinite(fresh)) {
      indexFundFlowCache.set(futu, { date: dateKey, value: fresh });
      return { symbol: futu, mainNetInflow: fresh };
    }
    const cached = indexFundFlowCache.get(futu);
    if (cached?.date === dateKey) {
      return { symbol: futu, mainNetInflow: cached.value, stale: true };
    }
    return { symbol: futu, mainNetInflow: null };
  });
}

async function attachMainlandIndexFundFlow<T extends { symbol: string; mainNetInflow: number | null }>(
  rows: T[],
): Promise<T[]> {
  const flows = await loadMarketIndexFundFlows();
  const flowByFutu = new Map(flows.map((item) => [item.symbol, item.mainNetInflow]));
  return rows.map((row) => {
    const mainNetInflow = flowByFutu.get(row.symbol);
    return mainNetInflow == null ? row : { ...row, mainNetInflow };
  });
}

export function mainlandSymbolFromFutuIndex(symbol: string): string | undefined {
  const normalized = normalizeSecurityCode(symbol.replace(/^([A-Z]{2})\.\./, "$1."));
  return normalized && isMainlandSecurity(normalized) ? normalized : undefined;
}

async function loadTrendChart(config: AppConfig, symbol: string, futuCode: string, ktype: TrendKtype, refresh = false): Promise<HoldingTrendChart> {
  const key = `${futuCode}:${ktype}`;
  const cached = cache.get(key);
  // 分时用短缓存；不要误用日 K 的 10 分钟 TTL，否则会长期卡住错误的昨收。
  const ttlMs = ktype === "rt" ? 60_000 : CACHE_TTL_MS;
  if (!refresh && cached && Date.now() - cached.at < ttlMs) return { ...cached.chart, symbol };
  const yahooSymbol = futuCode === "US..IXIC" ? "^IXIC" : futuCode === "US..SPX" ? "^GSPC" : null;
  if (ktype === "rt") {
    if (yahooSymbol) throw new Error("该指数暂无分时图，请查看日 K。");
    const rt = await queryFutuRtData(config, futuCode);
    const chart: HoldingTrendChart = {
      symbol,
      futuCode,
      ktype,
      ...buildIntradayTrendChart(rt.points, futuCode, rt.prevClose),
    };
    cache.set(key, { at: Date.now(), chart });
    return chart;
  }
  const range = trendRange(ktype);
  const bars = yahooSymbol
    ? await queryUsIndexHistory(yahooSymbol, ktype, range.start, range.end)
    : await queryFutuHistoryKline(config, futuCode, ktype, range.start, range.end);
  const chart: HoldingTrendChart = { symbol, futuCode, ktype, ...buildTrendChart(bars) };
  cache.set(key, { at: Date.now(), chart });
  return chart;
}

export async function loadHoldingTrends(config: AppConfig, positions: Array<HoldingQuote & { symbol: string }>): Promise<HoldingTrendSummary[]> {
  return mapPool(positions, 3, async (position) => {
    const { symbol } = position;
    try {
      const chart = await loadHoldingTrend(config, symbol, "1d");
      const spark = await loadIntradaySparkForSymbol(config, symbol, chart.futuCode, false);
      return {
        symbol,
        direction: chart.direction,
        reversal: holdingTrendReversal(chart, position),
        ma5Position: chart.ma5Position,
        intraday: spark.intraday,
        intradayNote: spark.intradayNote,
      };
    } catch (error) {
      const futuCode = toFutuSecurityCode(symbol);
      const spark = futuCode
        ? await loadIntradaySparkForSymbol(config, symbol, futuCode, false)
        : { intraday: null, intradayNote: "暂无分时" as const };
      return {
        symbol,
        direction: null,
        reversal: null,
        ma5Position: null,
        intraday: spark.intraday,
        intradayNote: spark.intradayNote,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export async function loadSymbolIntradaySpark(
  config: AppConfig,
  symbol: string,
  futuCode: string,
  refresh = false,
): Promise<IntradaySpark | null> {
  if (futuCode.startsWith("US..")) return null;
  const { intraday } = await loadIntradaySparkForSymbol(config, symbol, futuCode, false, refresh);
  return intraday;
}

async function loadIntradaySparkForSymbol(
  config: AppConfig,
  symbol: string,
  futuCode: string,
  usIndex: boolean,
  refresh = false,
): Promise<{ intraday: IntradaySpark | null; intradayNote: string | null }> {
  if (usIndex) return { intraday: null, intradayNote: "暂无分时" };
  try {
    const rt = await loadTrendChart(config, symbol, futuCode, "rt", refresh);
    const prices = rt.linePrices ?? [];
    const vwap = rt.vwap ?? [];
    const traded = trimIntradaySparkToTraded(prices, vwap, rt.dates);
    if (traded.prices.filter((price) => price != null).length < 2) return { intraday: null, intradayNote: "暂无分时" };
    return {
      intraday: { ...downsampleIntradaySpark(traded.prices, traded.vwap, 72, traded.times), prevClose: rt.prevClose ?? null },
      intradayNote: null,
    };
  } catch (error) {
    return { intraday: null, intradayNote: error instanceof Error ? error.message : "暂无分时" };
  }
}

export function holdingTrendReversal(chart: TrendChartModel, quote?: HoldingQuote): TrendReversal | null {
  if (chart.direction !== "down") return null;
  const date = chart.dates.at(-1);
  let price = chart.candles.at(-1)?.[1];
  if (date && quote?.latestPrice != null && quote.lastCheckedAt
    && shanghaiDate(new Date(quote.lastCheckedAt)) >= date) {
    price = quote.latestPrice;
  }

  const shortA = chart.shortA.at(-1);
  const shortB = chart.shortB.at(-1);
  const longA = chart.longA.at(-1);
  const longB = chart.longB.at(-1);
  if (price == null || shortA == null || shortB == null || longA == null || longB == null) return null;
  if (price > Math.max(longA, longB)) return "strong";
  if (price > Math.max(shortA, shortB)) return "weak";
  return null;
}

function trendRange(ktype: TrendKtype): { start: string; end: string } {
  const end = shanghaiDate(new Date());
  if (ktype === "1Y") return { start: "2000-01-01", end };
  const start = new Date();
  const years = ktype === "1w" ? 3 : ktype === "1M" ? 10 : ktype === "1Q" ? 20 : 1;
  start.setFullYear(start.getFullYear() - years);
  return { start: shanghaiDate(start), end };
}

function shanghaiDate(value: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

async function mapPool<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await run(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}
