import type { AppConfig } from "../config.js";
import { toFutuSecurityCode } from "./normalized-market.js";
import {
  loadMarketIndexFundFlows,
  loadMarketIndicesCore,
  loadSymbolIntradaySpark,
  type IntradaySpark,
} from "./portfolio-trend.js";

export interface PortfolioBarSource {
  id: string;
  symbol: string;
  latestName: string | null;
  latestPrice: number | null;
  dayChangePct: number | null;
  mainNetInflow: number | null;
}

export interface PortfolioBarQuote {
  id: string;
  symbol: string;
  name: string;
  price: number | null;
  dayChangePct: number | null;
  mainNetInflow: number | null;
  /** 当日分时预览。没有或尚未读到时为 null。 */
  intraday: IntradaySpark | null;
}

export interface PortfolioBarIndexInput {
  symbol: string;
  name: string;
  market: string;
  latest?: number | null;
  dayChangePct?: number | null;
  mainNetInflow?: number | null;
}

export interface PortfolioBarResult {
  quotes: PortfolioBarQuote[];
  indices: PortfolioBarQuote[];
  /** 指数行情是否已经完成过一次读取。未完成时指数列表为空。 */
  indicesReady: boolean;
}

const INDEX_TTL_MS = 45_000;
const SPARK_TTL_MS = 20_000;

interface SparkTarget {
  key: string;
  symbol: string;
  futuCode: string;
}

interface SparkEntry {
  at: number;
  intraday: IntradaySpark | null;
}

interface IndexCache {
  at: number;
  rows: PortfolioBarQuote[];
}

let indexCache: IndexCache | null = null;
let refreshing: Promise<void> | null = null;
const sparkEntries = new Map<string, SparkEntry>();
let sparkPending: SparkTarget[] = [];
let sparkPump: Promise<void> | null = null;

export function resetPortfolioBarFlowCache(): void {
  indexCache = null;
  refreshing = null;
  sparkEntries.clear();
  sparkPending = [];
  sparkPump = null;
}

export function toPortfolioBarIndexQuote(index: PortfolioBarIndexInput): PortfolioBarQuote {
  const code = index.symbol
    .replace(/^(?:US|SH|SZ|HK|BJ)(?:[.:-]|(?=\d+$))|[.:-](?:US|SH|SZ|HK|BJ)$/g, "")
    .replace(/^\.+/, "");
  return {
    id: index.symbol,
    symbol: `${index.market} · ${code}`,
    name: index.name,
    price: index.latest ?? null,
    dayChangePct: index.dayChangePct ?? null,
    mainNetInflow: index.mainNetInflow ?? null,
    intraday: null,
  };
}

export function sortPortfolioBarQuotes<T extends { dayChangePct: number | null; symbol: string }>(rows: T[]): T[] {
  return [...rows].sort((left, right) => {
    if (left.dayChangePct == null && right.dayChangePct == null) return left.symbol.localeCompare(right.symbol, "zh-CN");
    if (left.dayChangePct == null) return 1;
    if (right.dayChangePct == null) return -1;
    if (left.dayChangePct !== right.dayChangePct) return right.dayChangePct - left.dayChangePct;
    return left.symbol.localeCompare(right.symbol, "zh-CN");
  });
}

export async function loadPortfolioBarQuotes(
  positions: PortfolioBarSource[],
  options: {
    config?: AppConfig;
    now?: () => number;
    ttlMs?: number;
    waitForIndices?: boolean;
    loadIndices?: () => Promise<PortfolioBarIndexInput[]>;
    /** 测试注入分时读取。缺省时用富途当日分时，并沿用 20 秒缓存。 */
    loadSparks?: (targets: SparkTarget[]) => Promise<Array<{ key: string; intraday: IntradaySpark | null }>>;
    waitForSparks?: boolean;
    sparkTtlMs?: number;
  } = {},
): Promise<PortfolioBarResult> {
  const quotes = sortPortfolioBarQuotes(positions.map(toQuote));
  const now = options.now?.() ?? Date.now();
  const ttl = options.ttlMs ?? INDEX_TTL_MS;
  const canLoad = Boolean(options.loadIndices || options.config);
  const stale = canLoad && (!indexCache || now - indexCache.at >= ttl);
  if (stale) {
    if (!refreshing) {
      const task = refreshIndices(options).finally(() => {
        if (refreshing === task) refreshing = null;
      });
      refreshing = task;
    }
    if (options.waitForIndices && refreshing) await refreshing;
  } else if (options.waitForIndices && refreshing) {
    await refreshing;
  }
  const indexRows = indexCache?.rows ?? [];
  const sparkTask = requestSparks([
    ...holdingSparkTargets(positions),
    ...indexSparkTargets(indexRows),
  ], options);
  if (options.waitForSparks && sparkTask) await sparkTask;
  return {
    quotes: quotes.map((quote) => withIntraday(quote, quote.symbol)),
    indices: indexRows.map((quote) => withIntraday(quote, quote.id)),
    indicesReady: indexCache !== null,
  };
}

function toQuote(position: PortfolioBarSource): PortfolioBarQuote {
  return {
    id: position.id,
    symbol: position.symbol,
    name: position.latestName?.trim() || position.symbol,
    price: position.latestPrice,
    dayChangePct: position.dayChangePct,
    mainNetInflow: position.mainNetInflow,
    intraday: null,
  };
}

function withIntraday(quote: PortfolioBarQuote, key: string): PortfolioBarQuote {
  const intraday = previewSpark(sparkEntries.get(key)?.intraday ?? null);
  return intraday ? { ...quote, intraday } : quote;
}

function previewSpark(spark: IntradaySpark | null): IntradaySpark | null {
  if (!spark) return null;
  return { prices: spark.prices, vwap: spark.vwap, prevClose: spark.prevClose ?? null };
}

function holdingSparkTargets(positions: PortfolioBarSource[]): SparkTarget[] {
  const targets: SparkTarget[] = [];
  for (const position of positions) {
    const futuCode = toFutuSecurityCode(position.symbol);
    if (!futuCode) continue;
    targets.push({ key: position.symbol, symbol: position.symbol, futuCode });
  }
  return targets;
}

function indexSparkTargets(rows: PortfolioBarQuote[]): SparkTarget[] {
  const targets: SparkTarget[] = [];
  for (const row of rows) {
    if (row.id.startsWith("US..")) continue;
    targets.push({ key: row.id, symbol: row.id, futuCode: row.id });
  }
  return targets;
}

function requestSparks(targets: SparkTarget[], options: {
  config?: AppConfig;
  now?: () => number;
  loadSparks?: (targets: SparkTarget[]) => Promise<Array<{ key: string; intraday: IntradaySpark | null }>>;
  sparkTtlMs?: number;
}): Promise<void> | null {
  const loader = options.loadSparks ?? (options.config
    ? (due: SparkTarget[]) => loadLiveSparks(options.config!, due)
    : undefined);
  if (!loader || targets.length === 0) return sparkPump;
  const now = options.now?.() ?? Date.now();
  const ttl = options.sparkTtlMs ?? SPARK_TTL_MS;
  const due = dedupeTargets(targets).filter((target) => {
    const entry = sparkEntries.get(target.key);
    return !entry || now - entry.at >= ttl;
  });
  if (due.length === 0) return sparkPump;
  sparkPending.push(...due);
  if (!sparkPump) startSparkPump(loader, options);
  return sparkPump;
}

function startSparkPump(
  loader: (targets: SparkTarget[]) => Promise<Array<{ key: string; intraday: IntradaySpark | null }>>,
  options: { now?: () => number },
): void {
  const task = (async () => {
    while (sparkPending.length > 0) {
      const batch = dedupeTargets(sparkPending);
      sparkPending = [];
      if (batch.length === 0) break;
      await refreshSparks(batch, loader, options);
    }
  })().finally(() => {
    if (sparkPump !== task) return;
    sparkPump = null;
    if (sparkPending.length > 0) startSparkPump(loader, options);
  });
  sparkPump = task;
}

async function refreshSparks(
  due: SparkTarget[],
  loader: (targets: SparkTarget[]) => Promise<Array<{ key: string; intraday: IntradaySpark | null }>>,
  options: { now?: () => number },
): Promise<void> {
  const now = options.now?.() ?? Date.now();
  try {
    const rows = await loader(due);
    for (const row of rows) sparkEntries.set(row.key, { at: now, intraday: row.intraday });
  } catch {
    for (const target of due) {
      sparkEntries.set(target.key, { at: now, intraday: sparkEntries.get(target.key)?.intraday ?? null });
    }
  }
}

async function loadLiveSparks(
  config: AppConfig,
  targets: SparkTarget[],
): Promise<Array<{ key: string; intraday: IntradaySpark | null }>> {
  return mapPool(targets, 3, async (target) => ({
    key: target.key,
    intraday: await loadSymbolIntradaySpark(config, target.symbol, target.futuCode, true),
  }));
}

function dedupeTargets(targets: SparkTarget[]): SparkTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    if (seen.has(target.key)) return false;
    seen.add(target.key);
    return true;
  });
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

async function refreshIndices(options: {
  config?: AppConfig;
  loadIndices?: () => Promise<PortfolioBarIndexInput[]>;
}): Promise<void> {
  const loadIndices = options.loadIndices ?? (options.config
    ? () => loadDisplayedIndices(options.config!)
    : undefined);
  if (!loadIndices) return;
  try {
    const rows = await loadIndices();
    indexCache = { at: Date.now(), rows: rows.map(toPortfolioBarIndexQuote) };
  } catch {
    // 保留上一次成功的指数列表。持仓行情仍然返回。
    if (indexCache) indexCache = { ...indexCache, at: Date.now() };
  }
}

async function loadDisplayedIndices(config: AppConfig): Promise<PortfolioBarIndexInput[]> {
  const [rows, flows] = await Promise.all([
    loadMarketIndicesCore(config, false),
    loadMarketIndexFundFlows(config).catch(() => []),
  ]);
  const flowBySymbol = new Map(flows.map((item) => [item.symbol, item.mainNetInflow]));
  return rows.map((row) => ({
    symbol: row.symbol,
    name: row.name,
    market: row.market,
    latest: "latest" in row ? row.latest ?? null : null,
    dayChangePct: "dayChangePct" in row ? row.dayChangePct ?? null : null,
    mainNetInflow: flowBySymbol.get(row.symbol) ?? null,
  }));
}
