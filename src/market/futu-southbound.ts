import type { AppConfig } from "../config.js";
import { normalizeSecurityCode, toFutuSecurityCode } from "./normalized-market.js";
import {
  futuOpenApiGet,
  isFutuOpenApiConfigured,
  type FutuOpenApiRequestOptions,
} from "./futu-openapi.js";

const HOLD_RATIO_LIMIT = "5";

export interface HkSouthboundDayFlow {
  date?: string;
  netBuyShares?: number;
  netBuyAmount?: number;
  holdShares?: number;
  holdRatio?: number;
  closePrice?: number;
}

export interface HkSouthboundFlowRow {
  symbol: string;
  futuCode: string;
  asOf?: string;
  isToday: boolean;
  latestDailyData?: boolean;
  netBuyShares?: number;
  netBuyAmount?: number;
  netDirection: "inflow" | "outflow" | "flat" | "unknown";
  rank?: number;
  recentDays: HkSouthboundDayFlow[];
  message?: string;
}

export interface HkSouthboundFlowResult {
  source: "futu-openapi";
  amountUnit: "CNY";
  amountKind: "net";
  note: string;
  success: boolean;
  message?: string;
  rows: HkSouthboundFlowRow[];
}

interface StockConnectFlowPeriod {
  shares?: number;
  amount?: string;
  rank?: number;
}

interface StockConnectFlowData {
  latest_daily_data?: boolean;
  day?: StockConnectFlowPeriod;
}

interface StockConnectHoldRatioItem {
  timestamp?: number;
  hold_shares?: number;
  hold_ratio?: string;
  net_buy_shares?: number;
  net_buy_amount?: string;
  close_price?: string;
}

interface StockConnectHoldRatioData {
  items?: StockConnectHoldRatioItem[];
}

export async function queryHkSouthboundFlow(
  config: AppConfig,
  symbols: string[],
  options: FutuOpenApiRequestOptions & { today?: string } = {},
): Promise<HkSouthboundFlowResult> {
  const unique = [...new Set(symbols.map((symbol) => normalizeSecurityCode(symbol) ?? symbol))];
  const invalid = unique.filter((symbol) => !isHongKongSecurity(symbol));
  if (invalid.length > 0) {
    throw new Error(`只支持港股代码：${invalid.join(", ")}`);
  }
  if (!isFutuOpenApiConfigured(config) && !options.credentials) {
    return {
      source: "futu-openapi",
      amountUnit: "CNY",
      amountKind: "net",
      note: southboundNote(),
      success: false,
      message: "未配置富途 OpenAPI AppKey 与私钥。请在 Livermore 设置中填写，或写入本地 .env。",
      rows: [],
    };
  }

  const today = options.today ?? hongKongDate(new Date());
  const settled = await mapPool(unique, 4, async (symbol) => {
    const futuCode = toFutuSecurityCode(symbol);
    if (!futuCode) {
      return {
        error: `${symbol}: 无法转换为富途代码`,
        row: undefined,
      };
    }
    try {
      return { error: undefined, row: await queryOne(config, symbol, futuCode, today, options) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        error: `${symbol}: ${message}`,
        row: {
          symbol,
          futuCode,
          isToday: false,
          netDirection: "unknown" as const,
          recentDays: [],
          message,
        },
      };
    }
  });
  const rows: HkSouthboundFlowRow[] = [];
  const errors: string[] = [];
  for (const item of settled) {
    if (item.error) errors.push(item.error);
    if (item.row) rows.push(item.row);
  }

  return {
    source: "futu-openapi",
    amountUnit: "CNY",
    amountKind: "net",
    note: southboundNote(),
    success: errors.length === 0,
    ...(errors.length > 0 ? { message: errors.join("；") } : {}),
    rows,
  };
}

export function isHongKongSecurity(value: string): boolean {
  return (normalizeSecurityCode(value) ?? "").endsWith(".HK");
}

async function queryOne(
  config: AppConfig,
  symbol: string,
  futuCode: string,
  today: string,
  options: FutuOpenApiRequestOptions,
): Promise<HkSouthboundFlowRow> {
  const [flow, hold] = await Promise.all([
    futuOpenApiGet<StockConnectFlowData>(
      config,
      `/api/v1.0/quote/${futuCode}/stock-connect/flow`,
      {},
      options,
    ),
    futuOpenApiGet<StockConnectHoldRatioData>(
      config,
      `/api/v1.0/quote/${futuCode}/stock-connect/hold-ratio`,
      { limit: HOLD_RATIO_LIMIT },
      options,
    ),
  ]);

  const recentDays = (hold.items ?? []).map(parseHoldDay).filter((item) => item.date || item.netBuyAmount !== undefined);
  const latestHold = recentDays[0];
  const day = flow.day && Object.keys(flow.day).length > 0 ? flow.day : undefined;
  const netBuyAmount = latestHold?.netBuyAmount ?? parseAmount(day?.amount);
  const netBuyShares = latestHold?.netBuyShares ?? day?.shares;
  const asOf = latestHold?.date;
  const isToday = asOf === today;
  const empty = netBuyAmount === undefined && netBuyShares === undefined && recentDays.length === 0;

  return {
    symbol,
    futuCode,
    ...(asOf ? { asOf } : {}),
    isToday,
    ...(typeof flow.latest_daily_data === "boolean" ? { latestDailyData: flow.latest_daily_data } : {}),
    ...(netBuyShares === undefined ? {} : { netBuyShares }),
    ...(netBuyAmount === undefined ? {} : { netBuyAmount }),
    netDirection: directionOf(netBuyAmount),
    ...(day?.rank ? { rank: day.rank } : {}),
    recentDays,
    ...(empty
      ? { message: "该股暂无南向净买入数据，可能不是港股通标的。" }
      : !isToday && asOf
        ? { message: `最新南向数据日期为 ${asOf}，尚未更新到 ${today}。` }
        : {}),
  };
}

function parseHoldDay(item: StockConnectHoldRatioItem): HkSouthboundDayFlow {
  const date = item.timestamp ? hongKongDate(new Date(item.timestamp * 1000)) : undefined;
  const netBuyAmount = parseAmount(item.net_buy_amount);
  const holdRatio = parseAmount(item.hold_ratio);
  const closePrice = parseAmount(item.close_price);
  return {
    ...(date ? { date } : {}),
    ...(item.net_buy_shares === undefined ? {} : { netBuyShares: item.net_buy_shares }),
    ...(netBuyAmount === undefined ? {} : { netBuyAmount }),
    ...(item.hold_shares === undefined ? {} : { holdShares: item.hold_shares }),
    ...(holdRatio === undefined ? {} : { holdRatio }),
    ...(closePrice === undefined ? {} : { closePrice }),
  };
}

function parseAmount(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function directionOf(amount: number | undefined): HkSouthboundFlowRow["netDirection"] {
  if (amount === undefined) return "unknown";
  if (amount > 0) return "inflow";
  if (amount < 0) return "outflow";
  return "flat";
}

function hongKongDate(value: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(value);
}

function southboundNote(): string {
  return "个股南向接口返回净买入金额和股数，不拆分买入额与卖出额。正数为净流入，负数为净流出。通道级当日分时请另查南向合计，不能替代个股数据。";
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      output[index] = await fn(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return output;
}
