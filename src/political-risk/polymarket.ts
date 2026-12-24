import type { InvestmentDatabase } from "../storage/database.js";
import type { MarketSnapshot, PoliticalRisk } from "./store.js";

const gamma = "https://gamma-api.polymarket.com";
async function get(path: string): Promise<unknown> {
  const response = await fetch(gamma + path, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Polymarket HTTP ${response.status}`);
  return response.json();
}
function array(value: unknown): unknown[] {
  if (typeof value === "string") value = JSON.parse(value);
  return Array.isArray(value) ? value : [];
}
function numeric(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function probability(value: unknown): number | null {
  const number = numeric(value);
  return number !== null && number >= 0 && number <= 1 ? number : null;
}
export function parseMarket(raw: unknown, at = new Date().toISOString()): MarketSnapshot {
  if (!raw || typeof raw !== "object") throw new Error("无有效市场数据。");
  const value = raw as Record<string, unknown>;
  const outcomes = array(value.outcomes).map(item => String(item).toLowerCase());
  const prices = array(value.outcomePrices);
  const yes = probability(prices[outcomes.indexOf("yes")]);
  const no = probability(prices[outcomes.indexOf("no")]);
  if (yes === null || no === null) throw new Error("未找到有效的 Yes/No 市场报价。");
  return { at, question: String(value.question ?? ""), yes, no,
    liquidity: numeric(value.liquidityNum ?? value.liquidity),
    volume: numeric(value.volumeNum ?? value.volume), endDate: typeof value.endDate === "string" ? value.endDate : null,
    closed: value.closed === true,
    ...(typeof value.description === "string" ? { rules: value.description } : {}),
    ...(Array.isArray(value.events) && typeof value.events[0]?.slug === "string" ? { eventSlug: value.events[0].slug } : {}),
    resolution: typeof value.umaResolutionStatus === "string" ? value.umaResolutionStatus : null };
}
export async function searchMarkets(query: string) {
  const raw = await get("/public-search?q=" + encodeURIComponent(query)) as { events?: Array<{ markets?: unknown[] }> };
  return (raw.events ?? []).flatMap(event => event.markets ?? []).flatMap(item => {
    try {
      const market = item as Record<string, unknown>;
      return [{ slug: String(market.slug), ...parseMarket(market) }];
    } catch { return []; }
  }).slice(0, 25);
}
export async function refreshRiskMarket(database: InvestmentDatabase, risk: PoliticalRisk) {
  if (!risk.marketSlug) return null;
  let snapshot: MarketSnapshot;
  try {
    snapshot = parseMarket(await get("/markets/slug/" + encodeURIComponent(risk.marketSlug)));
  } catch (error) {
    snapshot = { at: new Date().toISOString(), question: "", yes: null, no: null, liquidity: null,
      volume: null, endDate: null, closed: false, resolution: null, error: error instanceof Error ? error.message : String(error) };
  }
  const previous = database.politicalRisks.saveSnapshot(risk.id, snapshot);
  const adverse = risk.adverseOutcome === "No" ? snapshot.no : snapshot.yes;
  const prior = risk.adverseOutcome === "No" ? previous?.no : previous?.yes;
  if (adverse !== null && prior != null && Math.abs(adverse - prior) >= 0.10) {
    database.saveAlert(null, adverse > prior && risk.severity >= 3 ? "warning" : "info",
      "政治风险概率变化 · " + risk.title,
      `不利结果由 ${(prior * 100).toFixed(1)}% 变为 ${(adverse * 100).toFixed(1)}%。\n${risk.impact}`);
  }
  return snapshot;
}
export async function refreshDuePoliticalRisks(database: InvestmentDatabase, now = Date.now()) {
  const due = database.politicalRisks.list().filter(risk => {
    if (!risk.marketSlug || database.watches.getWatch(risk.watchId)?.status !== "active") return false;
    const latest = database.politicalRisks.snapshots(risk.id, 1)[0];
    return !latest || now - Date.parse(latest.at) >= (latest.error ? 30 * 60_000 : 60 * 60_000);
  });
  await Promise.all(due.slice(0, 5).map(risk => refreshRiskMarket(database, risk)));
}
