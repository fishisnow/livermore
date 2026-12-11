import type { AppConfig } from "../config.js";
import { isTavilyUsageDepleted, type TavilyKeyUsage } from "./usage.js";
import type { InvestmentDatabase, McpServerRecord } from "../storage/database.js";
import { maskTavilyApiKey, mergeTavilyKeyLists, parseStoredTavilyApiKeys, tavilyKeyFingerprint } from "./keys.js";

const pools = new WeakMap<InvestmentDatabase, TavilyKeyPool>();

export function getTavilyKeyPool(database: InvestmentDatabase, config: AppConfig): TavilyKeyPool {
  let pool = pools.get(database);
  if (!pool) {
    pool = new TavilyKeyPool(database, config.timezone);
    pools.set(database, pool);
  }
  pool.refreshKeys(listConfiguredTavilyKeys(database, config));
  return pool;
}

export function listConfiguredTavilyKeys(database: InvestmentDatabase, config: AppConfig): string[] {
  const server = database.getMcpServer("tavily");
  return listTavilyKeysFromSources(config.tavilyApiKeys, server);
}

export function listTavilyKeysFromSources(envKeys: string[] | undefined, server: Pick<McpServerRecord, "apiKey" | "apiKeysJson"> | undefined): string[] {
  const stored = server ? parseStoredTavilyApiKeys(server.apiKeysJson) : [];
  const legacy = server?.apiKey ? [server.apiKey] : [];
  return mergeTavilyKeyLists(envKeys, stored, legacy);
}

export class TavilyKeyPool {
  private keys: string[] = [];
  private cursor = 0;

  constructor(
    private readonly database: InvestmentDatabase,
    private readonly timeZone: string,
  ) {
    this.cursor = this.database.getTavilyPoolCursor();
  }

  refreshKeys(keys: string[]): void {
    this.keys = keys;
    if (this.cursor >= this.keys.length) this.cursor = 0;
  }

  hasKeys(): boolean {
    return this.keys.length > 0;
  }

  /** 检测 / 登记工具时使用：不按本月 exhausted 过滤。 */
  pickAnyKey(): string | null {
    if (!this.keys.length) return null;
    const index = this.cursor % this.keys.length;
    const key = this.keys[index]!;
    this.cursor = (index + 1) % this.keys.length;
    this.database.setTavilyPoolCursor(this.cursor);
    return key;
  }

  keysForDiagnostics(): string[] {
    return this.keys.slice();
  }

  /** 为本轮调用挑选一个 key（轮询，跳过本月已耗尽的 key）。 */
  pickKey(): string | null {
    if (!this.keys.length) return null;
    const month = this.currentMonth();
    const start = this.cursor;
    for (let i = 0; i < this.keys.length; i += 1) {
      const index = (start + i) % this.keys.length;
      const key = this.keys[index]!;
      const fp = tavilyKeyFingerprint(key);
      if (!this.database.isTavilyKeyExhausted(fp, month)) {
        this.cursor = (index + 1) % this.keys.length;
        this.database.setTavilyPoolCursor(this.cursor);
        return key;
      }
    }
    return null;
  }

  /** 供单次 MCP 请求在额度错误时依次尝试剩余 key。 */
  keysForRetry(firstKey: string): string[] {
    const month = this.currentMonth();
    const ordered: string[] = [];
    const seen = new Set<string>();
    const push = (key: string) => {
      if (seen.has(key)) return;
      const fp = tavilyKeyFingerprint(key);
      if (this.database.isTavilyKeyExhausted(fp, month)) return;
      seen.add(key);
      ordered.push(key);
    };
    push(firstKey);
    for (const key of this.keys) push(key);
    return ordered;
  }

  recordUse(key: string): void {
    const fp = tavilyKeyFingerprint(key);
    this.database.incrementTavilyKeyUse(fp, this.currentMonth());
  }

  markExhausted(key: string): void {
    const fp = tavilyKeyFingerprint(key);
    this.database.markTavilyKeyExhausted(fp, this.currentMonth());
  }

  clearExhausted(key: string): void {
    const fp = tavilyKeyFingerprint(key);
    this.database.clearTavilyKeyExhausted(fp, this.currentMonth());
  }

  /** 按该 Key 的 /usage 覆盖本月耗尽标记。返回是否已用尽。 */
  syncFromUsage(key: string, usage: TavilyKeyUsage): boolean {
    const depleted = isTavilyUsageDepleted(usage);
    if (depleted) this.markExhausted(key);
    else this.clearExhausted(key);
    return depleted;
  }

  currentMonth(now = new Date()): string {
    return currentTavilyPoolMonth(this.timeZone, now);
  }
}

export function currentTavilyPoolMonth(timeZone: string, now = new Date()): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone,
    year: "numeric",
    month: "2-digit",
  });
  const parts = formatter.formatToParts(now);
  const year = parts.find((part) => part.type === "year")?.value ?? "1970";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  return `${year}-${month}`;
}

export function applyProbeUsageToPool(
  pool: TavilyKeyPool,
  keys: readonly string[],
  report: { keys: Array<{ index: number; usage?: TavilyKeyUsage; poolExhausted?: boolean }> },
): void {
  for (const item of report.keys) {
    const key = keys[item.index - 1];
    if (!key || !item.usage) continue;
    item.poolExhausted = pool.syncFromUsage(key, item.usage);
  }
}

export interface TavilyKeyPublicEntry {
  index: number;
  fingerprint: string;
  mask: string;
  exhausted: boolean;
}

export function listTavilyKeyPublicEntries(database: InvestmentDatabase, config: AppConfig): TavilyKeyPublicEntry[] {
  const month = currentTavilyPoolMonth(config.timezone);
  return listConfiguredTavilyKeys(database, config).map((key, index) => {
    const fingerprint = tavilyKeyFingerprint(key);
    return {
      index: index + 1,
      fingerprint,
      mask: maskTavilyApiKey(key),
      exhausted: database.isTavilyKeyExhausted(fingerprint, month),
    };
  });
}