import { Agent, fetch as undiciFetch } from "undici";

const DEFAULT_BASE = "https://8.138.161.7/api";
const DEFAULT_REFERER = "https://8.138.161.7/zh/market/industry-panorama";
const CACHE_MS = 5 * 60 * 1000;
const USER_AGENT = "Mozilla/5.0 (compatible; Livermore/1.0; +https://github.com/)";

export interface MarketBreadthRecord {
  date: string;
  breadth_type: string;
  sector: string;
  total_count: number;
  above_ma20_count?: number;
  breadth_pct: number;
}

export interface IndustryPanoramaSnapshot {
  source: "fishisnow";
  name: "行业全景";
  endpoint: string;
  success: boolean;
  message?: string;
  dates: string[];
  records: MarketBreadthRecord[];
}

interface UpstreamEnvelope {
  success?: boolean;
  error?: string;
  data?: {
    dates?: string[];
    records?: unknown[];
  };
}

const cache = new Map<string, { at: number; value: IndustryPanoramaSnapshot }>();

function resolveBaseUrl(): string {
  const raw = process.env.MARKET_BREADTH_API_BASE?.trim() || DEFAULT_BASE;
  return raw.replace(/\/+$/, "");
}

function insecureTlsRequired(url: string): boolean {
  const forced = (process.env.MARKET_BREADTH_TLS_INSECURE ?? "").toLowerCase();
  if (["1", "true", "yes"].includes(forced)) return true;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}

let insecureDispatcher: Agent | undefined;

async function upstreamFetch(url: string, init: RequestInit): Promise<Response> {
  if (!insecureTlsRequired(url)) return fetch(url, init);
  insecureDispatcher ??= new Agent({ connect: { rejectUnauthorized: false } });
  const headers = init.headers instanceof Headers
    ? Object.fromEntries(init.headers.entries())
    : Array.isArray(init.headers)
      ? Object.fromEntries(init.headers)
      : init.headers;
  const response = await undiciFetch(url, {
    dispatcher: insecureDispatcher,
    ...(init.method ? { method: init.method } : {}),
    ...(headers ? { headers } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  });
  return response as unknown as Response;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseRecords(value: unknown): MarketBreadthRecord[] {
  if (!Array.isArray(value)) return [];
  const records: MarketBreadthRecord[] = [];
  for (const item of value) {
    const row = record(item);
    const date = text(row?.date);
    const breadthType = text(row?.breadth_type);
    const sector = text(row?.sector);
    const breadthPct = num(row?.breadth_pct);
    if (!date || !breadthType || !sector || breadthPct === undefined) continue;
    const entry: MarketBreadthRecord = {
      date,
      breadth_type: breadthType,
      sector,
      total_count: num(row?.total_count) ?? 0,
      breadth_pct: breadthPct,
    };
    const above = num(row?.above_ma20_count);
    if (above !== undefined) entry.above_ma20_count = above;
    records.push(entry);
  }
  return records;
}

function blank(endpoint: string, message: string): IndustryPanoramaSnapshot {
  return {
    source: "fishisnow",
    name: "行业全景",
    endpoint,
    success: false,
    message,
    dates: [],
    records: [],
  };
}

export async function queryIndustryPanorama(options: {
  limit?: number;
  fetchImpl?: typeof fetch;
  now?: number;
} = {}): Promise<IndustryPanoramaSnapshot> {
  const limit = Math.max(1, Math.min(30, options.limit ?? 1));
  const base = resolveBaseUrl();
  const endpoint = `${base}/market_breadth?limit=${limit}`;
  const now = options.now ?? Date.now();
  const cacheKey = String(limit);
  const cached = cache.get(cacheKey);
  if (!options.fetchImpl && cached && now - cached.at < CACHE_MS) return cached.value;

  const fetchImpl = options.fetchImpl ?? ((input, init) => upstreamFetch(String(input), init ?? {}));
  try {
    const response = await fetchImpl(endpoint, {
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        Referer: DEFAULT_REFERER,
      },
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) {
      return blank(endpoint, `HTTP ${response.status}`);
    }
    const raw = await response.text();
    let payload: UpstreamEnvelope;
    try {
      payload = JSON.parse(raw) as UpstreamEnvelope;
    } catch {
      const hint = raw.includes("ICP") || raw.includes("<html") ? "上游返回 HTML（可能被备案拦截），请检查 MARKET_BREADTH_API_BASE" : "上游返回非 JSON";
      return blank(endpoint, hint);
    }
    if (!payload.success) {
      return blank(endpoint, text(payload.error) || "上游返回失败");
    }
    const dates = Array.isArray(payload.data?.dates) ? payload.data.dates.map((d) => text(d)).filter(Boolean) : [];
    const records = parseRecords(payload.data?.records);
    if (!dates.length || !records.length) {
      return blank(endpoint, "上游未返回行业宽度数据");
    }
    const snapshot: IndustryPanoramaSnapshot = {
      source: "fishisnow",
      name: "行业全景",
      endpoint,
      success: true,
      dates,
      records,
    };
    if (!options.fetchImpl) cache.set(cacheKey, { at: now, value: snapshot });
    return snapshot;
  } catch (error) {
    return blank(endpoint, error instanceof Error ? error.message : String(error));
  }
}