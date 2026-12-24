import type { AppConfig } from "../config.js";
import { localDate } from "../watch/time.js";
import { isHongKongSecurity, queryHkSouthboundFlow, type HkSouthboundFlowRow } from "./futu-southbound.js";
import { normalizeSecurityCode } from "./normalized-market.js";
import { previousTradingDay } from "./trading-day.js";
import type { FutuOpenApiRequestOptions } from "./futu-openapi.js";

const HK_TIME_ZONE = "Asia/Hong_Kong";
const CACHE_TTL_MS = 10 * 60_000;

export interface PortfolioSouthboundPosition {
  symbol: string;
  mainNetInflow: number | null;
  mainNetInflowKind?: "southbound";
  mainNetInflowAsOf?: string;
}

interface CacheEntry {
  at: number;
  amount: number | null;
  asOf?: string;
}

const cache = new Map<string, CacheEntry>();
let pending: Promise<void> | null = null;

export function resetPortfolioSouthboundCache(): void {
  cache.clear();
  pending = null;
}

export function displayedSouthboundNetInflow(
  row: Pick<HkSouthboundFlowRow, "asOf" | "netBuyAmount">,
  now: Date,
): number | null {
  if (row.netBuyAmount === undefined || !Number.isFinite(row.netBuyAmount)) return null;
  if (!row.asOf) return row.netBuyAmount;
  const today = localDate(now, HK_TIME_ZONE);
  if (row.asOf === today || row.asOf === previousTradingDay(today)) return row.netBuyAmount;
  return null;
}

export async function attachHkSouthboundInflows<T extends PortfolioSouthboundPosition>(
  config: AppConfig,
  positions: T[],
  options: FutuOpenApiRequestOptions & { now?: Date; ttlMs?: number; query?: typeof queryHkSouthboundFlow } = {},
): Promise<Array<T & PortfolioSouthboundPosition>> {
  const hkSymbols = [...new Set(positions
    .map((position) => normalizeSecurityCode(position.symbol) ?? position.symbol)
    .filter((symbol) => isHongKongSecurity(symbol)))];
  if (hkSymbols.length === 0) return positions;

  await refreshSouthboundCache(config, hkSymbols, options);
  return positions.map((position) => {
    const symbol = normalizeSecurityCode(position.symbol) ?? position.symbol;
    if (!isHongKongSecurity(symbol)) return position;
    const cached = cache.get(symbol);
    return {
      ...position,
      mainNetInflow: cached?.amount ?? null,
      mainNetInflowKind: "southbound",
      ...(cached?.asOf ? { mainNetInflowAsOf: cached.asOf } : {}),
    };
  });
}

async function refreshSouthboundCache(
  config: AppConfig,
  symbols: string[],
  options: FutuOpenApiRequestOptions & { now?: Date; ttlMs?: number; query?: typeof queryHkSouthboundFlow },
): Promise<void> {
  const now = options.now ?? new Date();
  const ttl = options.ttlMs ?? CACHE_TTL_MS;
  const missing = symbols.filter((symbol) => {
    const cached = cache.get(symbol);
    return !cached || now.getTime() - cached.at >= ttl;
  });
  if (missing.length === 0) return;
  if (pending) {
    await pending;
    return refreshSouthboundCache(config, symbols, options);
  }
  const task = loadMissing(config, missing, now, options).finally(() => {
    if (pending === task) pending = null;
  });
  pending = task;
  await task;
}

async function loadMissing(
  config: AppConfig,
  symbols: string[],
  now: Date,
  options: FutuOpenApiRequestOptions & { query?: typeof queryHkSouthboundFlow },
): Promise<void> {
  const query = options.query ?? queryHkSouthboundFlow;
  try {
    const result = await query(config, symbols, options);
    const bySymbol = new Map(result.rows.map((row) => [normalizeSecurityCode(row.symbol) ?? row.symbol, row]));
    for (const symbol of symbols) {
      const row = bySymbol.get(symbol);
      cache.set(symbol, {
        at: now.getTime(),
        amount: row ? displayedSouthboundNetInflow(row, now) : null,
        ...(row?.asOf ? { asOf: row.asOf } : {}),
      });
    }
  } catch {
    for (const symbol of symbols) {
      if (!cache.has(symbol)) cache.set(symbol, { at: now.getTime(), amount: null });
    }
  }
}
