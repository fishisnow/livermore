import type { InvestmentDatabase } from "../storage/database.js";
import { withHttpMcp, type HttpMcpSession } from "../mcp/http-mcp.js";
import { mcpEndpoint } from "../mcp/registry.js";
import type { PoliticalRisk } from "./store.js";

export type RiskHistoryWindow = "1d" | "1w" | "1m";
export interface RiskHistoryPoint { at: string; probability: number }
export interface RiskMarketHistory {
  points: RiskHistoryPoint[];
  fetchedAt: string;
  source: "polymarket" | "local";
  probability?: number;
  dayChange?: number;
  weekChange?: number;
  error?: string;
}

const endpoint = "https://mcp.polymarket.com/mcp";
const cache = new Map<string, { expiry: number; history: RiskMarketHistory }>();

async function call(session: HttpMcpSession, name: string, args: Record<string, unknown>) {
  const result = await session.callTool(name, args);
  const content = result.content.find(item => item && typeof item === "object" && "type" in item && item.type === "text") as { text?: string } | undefined;
  if (result.isError || !content?.text) throw new Error(content?.text || `${name} 无有效数据`);
  return JSON.parse(content.text);
}

function probability(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}
function change(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1 ? value : undefined;
}
export function parseHistoryPoints(raw: unknown): RiskHistoryPoint[] {
  const points = (raw as { points?: unknown[] })?.points;
  if (!Array.isArray(points)) return [];
  const unique = new Map<string, number>();
  for (const item of points) {
    if (!item || typeof item !== "object") continue;
    const point = item as { t?: unknown; p?: unknown };
    const price = probability(point.p);
    if (price === undefined || typeof point.t !== "string" || !Number.isFinite(Date.parse(point.t))) continue;
    unique.set(new Date(point.t).toISOString(), price);
  }
  return [...unique].map(([at, value]) => ({ at, probability: value })).sort((a, b) => a.at.localeCompare(b.at));
}

export async function loadRiskMarketHistory(
  database: InvestmentDatabase,
  risk: PoliticalRisk,
  window: RiskHistoryWindow,
  open?: (url: URL) => HttpMcpSession,
): Promise<RiskMarketHistory> {
  const fallback = (error: string): RiskMarketHistory => ({ points: [], fetchedAt: new Date().toISOString(), source: "local", error });
  if (!risk.marketSlug || !risk.adverseOutcome) return fallback("尚未关联预测市场");
  const server = database.listMcpServers().find(item => item.enabled && item.endpoint.replace(/\/$/, "") === endpoint);
  if (!server) return fallback("Polymarket 官方 MCP 尚未启用");
  const key = `${server.id}:${risk.marketSlug}:${risk.adverseOutcome}:${window}`;
  const previous = cache.get(key);
  if (previous && previous.expiry > Date.now() && !open) return previous.history;
  try {
    const history = await withHttpMcp(mcpEndpoint(server), async session => {
      const market = await call(session, "get_market", { marketSlug: risk.marketSlug, venue: "international" });
      const outcome = market.outcomes?.find((item: { label?: string }) => item.label?.toLowerCase() === risk.adverseOutcome?.toLowerCase());
      if (!outcome?.tokenId) throw new Error("未找到对应的不利结果合约");
      const current = probability(outcome.probability);
      const dayChange = change(outcome.priceChange?.oneDay);
      const weekChange = change(outcome.priceChange?.oneWeek);
      const raw = await call(session, "get_price_history", { tokenId: outcome.tokenId, venue: "international", window, maxPoints: 200 });
      return {
        points: parseHistoryPoints(raw),
        fetchedAt: new Date().toISOString(),
        source: "polymarket" as const,
        ...(current !== undefined ? { probability: current } : {}),
        ...(dayChange !== undefined ? { dayChange } : {}),
        ...(weekChange !== undefined ? { weekChange } : {}),
      };
    }, open);
    if (!open) {
      if (cache.size >= 200) cache.delete(cache.keys().next().value!);
      cache.set(key, { expiry: Date.now() + 10 * 60_000, history });
    }
    return history;
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error));
  }
}
