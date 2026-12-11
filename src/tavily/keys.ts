import { createHash } from "node:crypto";

const SEPARATORS = /[\n,;]+/;
export const TAVILY_KEY_MAX_LENGTH = 500;
export const TAVILY_KEYS_JSON_MAX_LENGTH = 5000;

/** 从文本解析多个 Tavily API Key（换行、逗号、分号分隔）。 */
export function parseTavilyKeyList(raw: string | null | undefined): string[] {
  if (raw == null || raw === "") return [];
  const parts = raw.trim().split(SEPARATORS).map((item) => item.trim()).filter(Boolean);
  return dedupeKeys(parts);
}

export function parseTavilyKeysFromEnv(source: NodeJS.ProcessEnv): string[] {
  const multi = parseTavilyKeyList(source.TAVILY_API_KEYS);
  const single = source.TAVILY_API_KEY?.trim();
  const merged = [...multi, ...(single ? [single] : [])];
  return dedupeKeys(merged);
}

export function mergeTavilyKeyLists(...lists: Array<string[] | undefined>): string[] {
  const merged: string[] = [];
  for (const list of lists) {
    if (!list?.length) continue;
    for (const key of list) {
      const trimmed = key.trim();
      if (trimmed) merged.push(trimmed);
    }
  }
  return dedupeKeys(merged);
}

export function parseStoredTavilyApiKeys(json: string | null | undefined): string[] {
  if (json == null || !json.trim()) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return parseTavilyKeyList(json);
    const keys = parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
    return dedupeKeys(keys);
  } catch {
    return parseTavilyKeyList(json);
  }
}

export function dedupeKeys(keys: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export function tavilyKeyFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

export function maskTavilyApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 10) return "••••••";
  const head = trimmed.slice(0, 6);
  const tail = trimmed.slice(-4);
  const hidden = Math.max(trimmed.length - head.length - tail.length, 4);
  return `${head}${"•".repeat(Math.min(hidden, 12))}${tail}`;
}

export function validateTavilyKeyList(keys: string[]): void {
  if (!keys.length) throw new Error("至少提供一个 Tavily API Key。");
  const serialized = JSON.stringify(keys);
  if (serialized.length > TAVILY_KEYS_JSON_MAX_LENGTH) {
    throw new Error(`Key 列表过长（上限 ${TAVILY_KEYS_JSON_MAX_LENGTH} 字符）。`);
  }
  keys.forEach((key, index) => {
    if (!key || key.length > TAVILY_KEY_MAX_LENGTH) {
      throw new Error(`第 ${index + 1} 个 Key 无效或超过 ${TAVILY_KEY_MAX_LENGTH} 个字符。`);
    }
  });
}

/** 解析账号池文本（不按整段长度限制单 Key 字段）。 */
export function parseTavilyKeyPoolInput(value: unknown): string[] | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new Error("apiKey 必须是文本。");
  const keys = parseTavilyKeyList(value);
  if (!keys.length) return null;
  validateTavilyKeyList(keys);
  return keys;
}