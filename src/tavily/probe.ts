import type { McpServerRecord } from "../storage/database.js";
import { withHttpMcp, type HttpMcpSession } from "../mcp/http-mcp.js";
import { attachTavilyKey } from "./mcp.js";
import { maskTavilyApiKey, tavilyKeyFingerprint } from "./keys.js";
import { errorMessage, isTavilyKeyRejected } from "./quota.js";
import { fetchTavilyKeyUsage, type TavilyKeyUsage } from "./usage.js";

export interface TavilyKeyProbeItem {
  index: number;
  fingerprint: string;
  mask: string;
  ok: boolean;
  error?: string;
  poolExhausted?: boolean;
  usage?: TavilyKeyUsage;
  usageError?: string;
}

export interface TavilyKeyProbeReport {
  total: number;
  available: number;
  keys: TavilyKeyProbeItem[];
}

export function formatTavilyKeyProbeSummary(report: TavilyKeyProbeReport): string {
  const bad = report.keys.filter((item) => !item.ok);
  if (!bad.length) return `${report.available}/${report.total} 个 Key 全部可用。`;
  const detail = bad.map((item) => `#${item.index}（${item.mask}）${item.error ? `：${item.error}` : ""}`).join("；");
  return `${report.available}/${report.total} 个 Key 可用。不可用：${detail}`;
}

export async function probeTavilyKeys(
  server: McpServerRecord,
  keys: string[],
  options?: {
    open?: (endpoint: URL) => HttpMcpSession;
    onUnavailable?: (key: string, error: string) => void;
    includeUsage?: boolean;
    fetchImpl?: typeof fetch;
    isPoolExhausted?: (fingerprint: string) => boolean;
  },
): Promise<TavilyKeyProbeReport> {
  const items: TavilyKeyProbeItem[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    const fingerprint = tavilyKeyFingerprint(key);
    const poolExhausted = options?.isPoolExhausted?.(fingerprint) ?? false;
    try {
      await withHttpMcp(
        attachTavilyKey(server, key),
        (session) => session.listToolDescriptors(),
        ...(options?.open ? [options.open] as const : []),
      );
      items.push({ index: index + 1, fingerprint, mask: maskTavilyApiKey(key), ok: true, poolExhausted });
    } catch (error) {
      const message = errorMessage(error);
      items.push({ index: index + 1, fingerprint, mask: maskTavilyApiKey(key), ok: false, error: message, poolExhausted });
      if (isTavilyKeyRejected(message)) options?.onUnavailable?.(key, message);
    }
  }
  if (options?.includeUsage !== false) {
    await Promise.all(keys.map(async (key, index) => {
      const item = items[index];
      if (!item) return;
      const usage = options?.fetchImpl
        ? await fetchTavilyKeyUsage(key, { fetchImpl: options.fetchImpl })
        : await fetchTavilyKeyUsage(key);
      if (usage.ok) item.usage = usage.usage;
      else item.usageError = usage.error;
    }));
  }
  return {
    total: keys.length,
    available: items.filter((item) => item.ok).length,
    keys: items,
  };
}