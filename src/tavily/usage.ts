export interface TavilyKeyUsage {
  usage: number;
  limit: number | null;
  searchUsage?: number;
  extractUsage?: number;
  currentPlan?: string;
  planUsage?: number;
  planLimit?: number;
}

export type TavilyKeyUsageResult =
  | { ok: true; usage: TavilyKeyUsage }
  | { ok: false; error: string };

const USAGE_URL = "https://api.tavily.com/usage";

export async function fetchTavilyKeyUsage(
  apiKey: string,
  options?: { fetchImpl?: typeof fetch },
): Promise<TavilyKeyUsageResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        Accept: "application/json",
      },
    });
    const text = await response.text();
    if (!response.ok) {
      return { ok: false, error: text.trim() || `HTTP ${response.status}` };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      return { ok: false, error: "用量接口返回了非 JSON 数据。" };
    }
    return { ok: true, usage: parseUsagePayload(payload) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseUsagePayload(payload: unknown): TavilyKeyUsage {
  const root = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const key = root.key && typeof root.key === "object" ? root.key as Record<string, unknown> : {};
  const account = root.account && typeof root.account === "object" ? root.account as Record<string, unknown> : {};
  const usage: TavilyKeyUsage = {
    usage: numberField(key.usage) ?? 0,
    limit: nullableNumber(key.limit),
  };
  const searchUsage = numberField(key.search_usage);
  if (searchUsage !== undefined) usage.searchUsage = searchUsage;
  const extractUsage = numberField(key.extract_usage);
  if (extractUsage !== undefined) usage.extractUsage = extractUsage;
  const currentPlan = stringField(account.current_plan);
  if (currentPlan) usage.currentPlan = currentPlan;
  const planUsage = numberField(account.plan_usage);
  if (planUsage !== undefined) usage.planUsage = planUsage;
  const planLimit = numberField(account.plan_limit);
  if (planLimit !== undefined) usage.planLimit = planLimit;
  return usage;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Key 额度或账号套餐额度用尽。limit 为空表示不限。 */
export function isTavilyUsageDepleted(usage: TavilyKeyUsage): boolean {
  const keyDepleted = typeof usage.limit === "number" && usage.limit > 0 && usage.usage >= usage.limit;
  const planDepleted = typeof usage.planLimit === "number" && usage.planLimit > 0
    && typeof usage.planUsage === "number" && usage.planUsage >= usage.planLimit;
  return keyDepleted || planDepleted;
}

export function formatTavilyKeyUsageLine(usage: TavilyKeyUsage): string {
  const limit = usage.limit === null ? "不限" : String(usage.limit);
  const parts = [`${usage.usage} / ${limit}`];
  if (usage.searchUsage !== undefined) parts.push(`搜索 ${usage.searchUsage}`);
  if (usage.currentPlan) parts.push(usage.currentPlan);
  return parts.join(" · ");
}