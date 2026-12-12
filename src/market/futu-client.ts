import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config.js";
import { projectSkillsDirectory } from "../project-paths.js";
import { ATR_DAILY_BAR_COUNT, atrStopFromDailyBars } from "./atr.js";
import {
  normalizeSecurityCode,
  toFutuSecurityCode,
  type NormalizedMarketQuote,
} from "./normalized-market.js";

const execFileAsync = promisify(execFile);
export const futuSnapshotScriptPath = path.join(
  projectSkillsDirectory,
  "futuapi",
  "scripts",
  "quote",
  "get_snapshot.py",
);
export const futuKlineScriptPath = path.join(
  projectSkillsDirectory,
  "futuapi",
  "scripts",
  "quote",
  "get_kline.py",
);
export const futuRtDataScriptPath = path.join(
  projectSkillsDirectory,
  "futuapi",
  "scripts",
  "quote",
  "get_rt_data.py",
);
export const futuMainInflowScriptPath = path.join(
  projectSkillsDirectory,
  "futuapi",
  "scripts",
  "quote",
  "get_main_inflows.py",
);
export const futuIndicatorScriptPath = path.join(
  projectSkillsDirectory,
  "futuapi",
  "scripts",
  "quote",
  "get_indicator_calc_result.py",
);
export const futuNewsScriptPath = path.join(
  projectSkillsDirectory,
  "futuapi",
  "scripts",
  "quote",
  "get_search_news.py",
);

interface FutuSnapshotRow {
  code?: string;
  name?: string;
  last_price?: number;
  prev_close?: number;
  [key: string]: unknown;
}

interface FutuKlineRow {
  time?: string;
  high?: number;
  low?: number;
  close?: number;
  [key: string]: unknown;
}

interface FutuIndicatorResult {
  success?: boolean;
  err_msg?: string;
  outputs?: Array<{ name?: string }>;
  output_rows?: Array<{ time?: string; values?: unknown[] }>;
}

export interface FutuMarketRow {
  requestedSymbol: string;
  symbol: string;
  futuCode?: string;
  name?: string;
  currentPrice?: number;
  dayChangePct?: number;
  rsi?: number;
  macd?: number;
  atr?: number;
  atrStopLoss?: number;
  asOf?: string;
  error?: string;
  raw: {
    snapshot?: FutuSnapshotRow;
    klineCount?: number;
    indicatorEngine?: "Futu OpenD";
  };
}

export interface FutuMarketResult {
  source: "futuapi";
  rows: FutuMarketRow[];
}

export interface FutuNewsItem {
  title?: string;
  news_sub_type?: string;
  source?: string;
  publish_time?: string;
  related_securities?: unknown;
  url?: string;
  [key: string]: unknown;
}

export interface FutuNewsQueryResult {
  keyword: string;
  items: FutuNewsItem[];
  error?: string;
}

export interface FutuNewsResult {
  source: "futuapi";
  queries: FutuNewsQueryResult[];
}

export async function queryFutuMarket(
  config: AppConfig,
  symbols: string[],
): Promise<FutuMarketResult> {
  const requested = [...new Set(symbols.map((symbol) => symbol.trim()).filter(Boolean))];
  if (requested.length === 0 || requested.length > 50) {
    throw new Error("Futu market query requires between 1 and 50 security symbols.");
  }
  const mapped = requested.map((requestedSymbol) => {
    const symbol = normalizeSecurityCode(requestedSymbol) ?? requestedSymbol.toUpperCase();
    return { requestedSymbol, symbol, futuCode: toFutuSecurityCode(requestedSymbol) };
  });
  const supported = mapped.filter(
    (item): item is typeof item & { futuCode: string } => item.futuCode !== undefined,
  );
  const snapshots = supported.length > 0
    ? await readSnapshots(config, supported.map((item) => item.futuCode))
    : new Map<string, FutuSnapshotRow>();
  const rows: FutuMarketRow[] = [];

  for (const item of mapped) {
    if (!item.futuCode) {
      rows.push({
        requestedSymbol: item.requestedSymbol,
        symbol: item.symbol,
        error: `futuapi 不支持或无法识别代码 ${item.requestedSymbol}；仅支持 SH、SZ、HK`,
        raw: {},
      });
      continue;
    }
    const snapshot = snapshots.get(item.futuCode);
    let klines: FutuKlineRow[] = [];
    let klineError: string | undefined;
    try {
      klines = await readDailyKlines(config, item.futuCode);
    } catch (error) {
      klineError = errorMessage(error);
    }
    let rsi: number | undefined;
    let macd: number | undefined;
    if (klines.length > 0) {
      try {
        ({ rsi, macd } = await readTechnicalIndicators(config, item.futuCode, klines));
      } catch (error) {
        klineError = [klineError, `Futu 指标计算不可用：${errorMessage(error)}`]
          .filter(Boolean)
          .join("；");
      }
    }
    const lastKline = klines.at(-1);
    const currentPrice = positiveNumber(snapshot?.last_price) ?? positiveNumber(lastKline?.close);
    const atrStop = currentPrice === undefined ? null : atrStopFromDailyBars(klines, currentPrice);
    const previousClose = positiveNumber(snapshot?.prev_close) ?? positiveNumber(klines.at(-2)?.close);
    rows.push({
      requestedSymbol: item.requestedSymbol,
      symbol: item.symbol,
      futuCode: item.futuCode,
      ...(text(snapshot?.name) ? { name: text(snapshot?.name)! } : {}),
      ...(currentPrice === undefined ? {} : { currentPrice }),
      ...(currentPrice === undefined || previousClose === undefined
        ? {}
        : { dayChangePct: round(((currentPrice - previousClose) / previousClose) * 100) }),
      ...(rsi === undefined ? {} : { rsi }),
      ...(macd === undefined ? {} : { macd }),
      ...(atrStop ? { atr: round(atrStop.atr), atrStopLoss: round(atrStop.stopLoss) } : {}),
      ...(text(lastKline?.time) ? { asOf: text(lastKline?.time)! } : {}),
      ...(klineError ? { error: `日 K 线/技术指标不可用：${klineError}` } : {}),
      raw: {
        ...(snapshot ? { snapshot } : {}),
        klineCount: klines.length,
        ...(rsi !== undefined || macd !== undefined ? { indicatorEngine: "Futu OpenD" } : {}),
      },
    });
  }
  return { source: "futuapi", rows };
}

export async function queryFutuNews(
  config: AppConfig,
  keywords: string[],
  maxCount = 3,
): Promise<FutuNewsResult> {
  const requested = [...new Set(keywords.map((keyword) => keyword.trim()).filter(Boolean))];
  if (requested.length === 0 || requested.length > 10) {
    throw new Error("Futu news query requires between 1 and 10 keywords.");
  }
  const count = Math.min(5, Math.max(1, Math.trunc(maxCount)));
  const queries: FutuNewsQueryResult[] = [];
  for (const keyword of requested) {
    try {
      const output = await runFutuScript(
        config,
        futuNewsScriptPath,
        [keyword, "--max-count", String(count), "--news-sub-type", "ALL", "--json"],
        35_000,
      );
      const parsed = parseJson<{ data?: FutuNewsItem[]; error?: string }>(
        output,
        `Futu news search ${keyword}`,
      );
      queries.push({
        keyword,
        items: parsed.data ?? [],
        ...(parsed.error ? { error: parsed.error } : {}),
      });
    } catch (error) {
      queries.push({ keyword, items: [], error: errorMessage(error) });
    }
  }
  return { source: "futuapi", queries };
}

export function normalizeFutuResult(result: FutuMarketResult): NormalizedMarketQuote[] {
  return result.rows.map((row) => ({
    symbol: row.symbol,
    ...(row.name === undefined ? {} : { name: row.name }),
    ...(row.currentPrice === undefined ? {} : { currentPrice: row.currentPrice }),
    ...(row.dayChangePct === undefined ? {} : { dayChangePct: row.dayChangePct }),
    ...(row.rsi === undefined ? {} : { rsi: row.rsi }),
    ...(row.macd === undefined ? {} : { macd: row.macd }),
    ...(row.atr === undefined ? {} : { atr: row.atr }),
    ...(row.atrStopLoss === undefined ? {} : { atrStopLoss: row.atrStopLoss }),
    evidence: [{
      source: "futuapi",
      row: {
        requestedSymbol: row.requestedSymbol,
        ...(row.futuCode ? { futuCode: row.futuCode } : {}),
        ...(row.asOf ? { asOf: row.asOf } : {}),
        ...(row.error ? { error: row.error } : {}),
        ...row.raw,
      },
    }],
  }));
}

async function readSnapshots(
  config: AppConfig,
  codes: string[],
): Promise<Map<string, FutuSnapshotRow>> {
  const output = await runFutuScript(config, futuSnapshotScriptPath, [...codes, "--json"], 35_000);
  const parsed = parseJson<{ data?: FutuSnapshotRow[] }>(output, "Futu snapshot");
  return new Map((parsed.data ?? [])
    .filter((row) => text(row.code))
    .map((row) => [text(row.code)!, row]));
}

async function readTechnicalIndicators(
  config: AppConfig,
  code: string,
  klines: FutuKlineRow[],
): Promise<{ rsi?: number; macd?: number }> {
  const directory = await mkdtemp(path.join(tmpdir(), "livermore-futu-"));
  const filename = path.join(directory, "daily-kline.json");
  try {
    await writeFile(filename, JSON.stringify({
      code,
      ktype: "1d",
      data: klines,
    }), "utf8");
    const [rsiResult, macdResult] = await Promise.all([
      readIndicator(config, filename, "RSI", ["0=14", "1=14", "2=14"]),
      readIndicator(config, filename, "MACD", ["0=12", "1=26", "2=9"]),
    ]);
    return {
      ...(extractIndicatorValue(rsiResult, "RSI1") === undefined
        ? {}
        : { rsi: extractIndicatorValue(rsiResult, "RSI1")! }),
      ...(extractIndicatorValue(macdResult, "MACD") === undefined
        ? {}
        : { macd: extractIndicatorValue(macdResult, "MACD")! }),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readIndicator(
  config: AppConfig,
  klFile: string,
  shortName: "RSI" | "MACD",
  params: string[],
): Promise<FutuIndicatorResult> {
  const args = [
    "--short-name", shortName,
    "--lang", "1",
    "--kl-file", klFile,
    ...params.flatMap((value) => ["--param", value]),
    "--json",
  ];
  const output = await runFutuScript(config, futuIndicatorScriptPath, args, 75_000);
  const result = parseJson<FutuIndicatorResult>(output, `Futu indicator ${shortName}`);
  if (!result.success) throw new Error(result.err_msg || `${shortName} calculation failed`);
  return result;
}

export function extractIndicatorValue(
  result: FutuIndicatorResult,
  outputName: string,
): number | undefined {
  const index = (result.outputs ?? []).findIndex(
    (output) => text(output.name)?.toUpperCase() === outputName.toUpperCase(),
  );
  if (index < 0) return undefined;
  const value = result.output_rows?.at(-1)?.values?.[index];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? round(parsed) : undefined;
}

export interface FutuHistoryBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover?: number;
}

const HISTORY_KTYPES = new Set(["1d", "1w", "1M", "1Q", "1Y"]);

export interface FutuRtPoint {
  time: string;
  price: number;
  avgPrice: number | null;
  volume: number;
  turnover: number;
}

export interface FutuRtData {
  points: FutuRtPoint[];
  /** 昨收；用于分时涨跌幅，不能用当日均价或首笔价代替。 */
  prevClose: number | null;
}

export async function queryFutuRtData(config: AppConfig, futuCode: string): Promise<FutuRtData> {
  const output = await runFutuScript(config, futuRtDataScriptPath, [futuCode, "--json"], 45_000);
  const parsed = parseJson<{ data?: Array<Record<string, unknown>>; prev_close?: number; error?: string }>(output, `Futu RT ${futuCode}`);
  if (parsed.error) throw new Error(parsed.error);
  const points = (parsed.data ?? []).flatMap((row) => {
    const time = text(row.time);
    const price = positiveNumber(row.price);
    if (!time || price === undefined) return [];
    const avgPrice = positiveNumber(row.avg_price);
    const volume = Number(row.volume);
    const turnover = positiveNumber(row.turnover) ?? 0;
    return [{
      time,
      price,
      avgPrice: avgPrice ?? null,
      volume: Number.isFinite(volume) ? volume : 0,
      turnover,
    }];
  });
  if (points.length === 0) throw new Error("暂无分时数据。请确认 Futu OpenD 已连接且在交易时段。");
  let prevClose = positiveNumber(parsed.prev_close) ?? null;
  // 桌面工作区可能仍是旧版 get_rt_data.py（无 prev_close）；回退快照昨收。
  if (prevClose == null) {
    try {
      const snapshot = (await readSnapshots(config, [futuCode])).get(futuCode);
      prevClose = positiveNumber(snapshot?.prev_close) ?? null;
    } catch {
      prevClose = null;
    }
  }
  return { points, prevClose };
}

export async function queryFutuHistoryKline(
  config: AppConfig,
  futuCode: string,
  ktype: string,
  start: string,
  end: string,
): Promise<FutuHistoryBar[]> {
  if (!HISTORY_KTYPES.has(ktype)) throw new Error(`不支持的 K 线周期：${ktype}`);
  const output = await runFutuScript(
    config,
    futuKlineScriptPath,
    [futuCode, "--ktype", ktype, "--start", start, "--end", end, "--num", "1000", "--rehab", "forward", "--json"],
    60_000,
  );
  const parsed = parseJson<{ data?: FutuKlineRow[]; error?: string }>(output, `Futu K-line ${futuCode}`);
  if (parsed.error) throw new Error(parsed.error);
  return (parsed.data ?? []).flatMap((row) => {
    const date = text(row.time)?.slice(0, 10);
    const open = positiveNumber(row.open);
    const high = positiveNumber(row.high);
    const low = positiveNumber(row.low);
    const close = positiveNumber(row.close);
    if (!date || open === undefined || high === undefined || low === undefined || close === undefined) return [];
    const volume = Number(row.volume);
    const turnover = positiveNumber(row.turnover) ?? 0;
    return [{ date, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0, turnover }];
  });
}

/** 港股、美股主力净流入：特大单净额 + 大单净额。代码失败时该只为 null。 */
export async function queryFutuMainNetInflows(
  config: AppConfig,
  codes: string[],
): Promise<Map<string, number | null>> {
  const unique = [...new Set(codes.map((code) => code.trim()).filter(Boolean))];
  const result = new Map<string, number | null>();
  if (unique.length === 0) return result;
  const output = await runFutuScript(config, futuMainInflowScriptPath, unique, 45_000);
  const parsed = parseJson<{ flows?: Array<{ code?: string; mainInFlow?: number | null }> }>(
    output,
    "Futu main inflow",
  );
  for (const row of parsed.flows ?? []) {
    if (!row.code) continue;
    const value = row.mainInFlow;
    result.set(row.code, typeof value === "number" && Number.isFinite(value) ? value : null);
  }
  return result;
}

async function readDailyKlines(config: AppConfig, code: string): Promise<FutuKlineRow[]> {
  const output = await runFutuScript(
    config,
    futuKlineScriptPath,
    [code, "--ktype", "1d", "--num", String(ATR_DAILY_BAR_COUNT), "--rehab", "forward", "--json"],
    35_000,
  );
  const parsed = parseJson<{ data?: FutuKlineRow[] }>(output, `Futu K-line ${code}`);
  return parsed.data ?? [];
}

async function runFutuScript(
  config: AppConfig,
  script: string,
  args: string[],
  timeout: number,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(config.futuPythonExecutable, [script, ...args], {
      cwd: path.dirname(script),
      env: {
        ...process.env,
        FUTU_OPEND_HOST: config.futuOpenDHost,
        FUTU_OPEND_PORT: String(config.futuOpenDPort),
      },
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
    return String(stdout);
  } catch (error) {
    const detail = commandOutput(error);
    throw new Error(detail || `futuapi command failed: ${errorMessage(error)}`);
  }
}

function parseJson<T>(value: string, label: string): T {
  const candidates = [value.trim(), ...value.split(/\r?\n/).map((line) => line.trim()).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // Futu SDK may write connection logs to stdout around the JSON line.
    }
  }
  throw new Error(`${label} returned invalid JSON: ${value.slice(0, 500)}`);
}

function positiveNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function text(value: unknown): string | undefined {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || undefined;
}

function round(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function commandOutput(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const value = error as { stdout?: string | Buffer; stderr?: string | Buffer };
  return String(value.stdout || value.stderr || "").trim().slice(0, 50_000);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
