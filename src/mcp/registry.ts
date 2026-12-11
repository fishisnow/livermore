import type { AppConfig } from "../config.js";
import type { InvestmentDatabase, McpServerRecord } from "../storage/database.js";
import {
  dedupeKeys,
  parseStoredTavilyApiKeys,
  parseTavilyKeyList,
  parseTavilyKeyPoolInput,
  tavilyKeyFingerprint,
  validateTavilyKeyList,
} from "../tavily/keys.js";
import { listConfiguredTavilyKeys, listTavilyKeyPublicEntries, type TavilyKeyPublicEntry } from "../tavily/pool.js";

export class McpConfigError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

export const SYSTEM_TAVILY_ID = "tavily";

export interface McpEditableConfig {
  name: string;
  url: string;
  description: string;
  authQueryParam: string | null;
  apiKey: string;
}

export interface PublicMcpServer {
  id: string;
  name: string;
  label: string;
  endpoint: string;
  enabled: boolean;
  description: string;
  system: boolean;
  briefingSearch: boolean;
  authQueryParam: string | null;
  hasApiKey: boolean;
  status: "disabled" | "needs-configuration" | "configured";
  lastError: string | null;
  transport: "HTTP MCP";
  toolCount: number;
  tools: Array<{ name: string; description: string }>;
  config: McpEditableConfig;
  tavilyKeys?: TavilyKeyPublicEntry[];
}

export type BriefingMcpResolution =
  | { state: "ready"; endpoint: string; server: McpServerRecord }
  | { state: "disabled"; name: string }
  | { state: "missing-key"; name: string }
  | { state: "absent" };

const NAME_LIMIT = 80;
const API_KEYS_LIMIT = 5_000;
const DESCRIPTION_LIMIT = 300;
const ENDPOINT_LIMIT = 500;
const KEY_LIMIT = 500;

export function isSystemMcp(id: string): boolean {
  return id === SYSTEM_TAVILY_ID;
}

export function toPublicMcp(
  server: McpServerRecord,
  context?: { database: InvestmentDatabase; config: AppConfig },
): PublicMcpServer {
  return {
    id: server.id,
    name: server.name,
    label: server.name,
    endpoint: server.endpoint,
    enabled: server.enabled,
    description: server.description,
    system: isSystemMcp(server.id),
    briefingSearch: server.briefingSearch,
    authQueryParam: server.authQueryParam,
    hasApiKey: serverHasStoredKey(server),
    status: mcpStatus(server),
    lastError: server.lastError,
    transport: "HTTP MCP",
    toolCount: server.tools.length,
    tools: server.tools.map(({ name, description }) => ({ name, description })),
    config: editableConfig(server),
    ...(server.id === SYSTEM_TAVILY_ID && context
      ? { tavilyKeys: listTavilyKeyPublicEntries(context.database, context.config) }
      : {}),
  };
}

export function editableConfig(server: McpServerRecord): McpEditableConfig {
  return {
    name: server.name,
    url: server.endpoint,
    description: server.description,
    authQueryParam: server.authQueryParam,
    apiKey: "",
  };
}

export function mcpStatus(server: Pick<McpServerRecord, "enabled" | "briefingSearch" | "apiKey" | "apiKeysJson" | "id">): PublicMcpServer["status"] {
  if (!server.enabled) return "disabled";
  if (server.briefingSearch && !serverHasStoredKey(server)) return "needs-configuration";
  return "configured";
}

export function resolveBriefingMcp(servers: readonly McpServerRecord[], config?: AppConfig, database?: InvestmentDatabase): BriefingMcpResolution {
  const selected = servers.find((server) => server.id === SYSTEM_TAVILY_ID) ?? servers.find((server) => server.briefingSearch);
  if (!selected) return { state: "absent" };
  if (!selected.enabled) return { state: "disabled", name: selected.name };
  if (selected.id === SYSTEM_TAVILY_ID && config && database) {
    if (!listConfiguredTavilyKeys(database, config).length) return { state: "missing-key", name: selected.name };
    return { state: "ready", endpoint: selected.endpoint, server: selected };
  }
  if (!selected.apiKey) return { state: "missing-key", name: selected.name };
  return { state: "ready", endpoint: selected.endpoint, server: selected };
}

export function mcpEndpointBase(server: Pick<McpServerRecord, "endpoint">): URL {
  return new URL(server.endpoint);
}

export function setMcpAuthKey(endpoint: URL, authQueryParam: string | null, apiKey: string): void {
  if (authQueryParam) endpoint.searchParams.set(authQueryParam, apiKey);
}

export function mcpEndpoint(server: Pick<McpServerRecord, "endpoint" | "apiKey" | "authQueryParam">): URL {
  const endpoint = mcpEndpointBase(server);
  if (server.apiKey && server.authQueryParam) setMcpAuthKey(endpoint, server.authQueryParam, server.apiKey);
  return endpoint;
}

export function createMcpServer(database: InvestmentDatabase, input: unknown): McpServerRecord {
  const config = parseEditableConfig(input, false);
  if (!config.name || !config.url) throw new McpConfigError("JSON 需要 name 和 url。");
  return database.insertMcpServer({
    name: config.name,
    endpoint: config.url,
    enabled: true,
    apiKey: config.apiKey || null,
    authQueryParam: config.authQueryParam ?? null,
    description: config.description ?? "",
    briefingSearch: false,
  });
}

export function updateMcpServer(database: InvestmentDatabase, id: string, input: unknown): McpServerRecord {
  const current = requireServer(database, id);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new McpConfigError("MCP 配置必须是 JSON 对象。");
  const body = input as Record<string, unknown>;

  if (isSystemMcp(id)) {
    const patch: { enabled?: boolean; apiKey?: string | null; apiKeysJson?: string | null } = {};
    if ("enabled" in body) patch.enabled = requiredBoolean(body.enabled, "enabled");
    if ("tavilyKeyPatch" in body) {
      const merged = applyTavilyKeyPatch(current, parseTavilyKeyPatch(body.tavilyKeyPatch));
      if (!merged.length) throw new McpConfigError("至少保留一个 Tavily API Key。");
      patch.apiKeysJson = serializeApiKeys(merged);
      patch.apiKey = merged[0] ?? null;
    } else if ("apiKeys" in body) {
      const keys = parseApiKeysField(body.apiKeys);
      if (!keys.length) throw new McpConfigError("至少提供一个 Tavily API Key。");
      patch.apiKeysJson = serializeApiKeys(keys);
      patch.apiKey = keys[0] ?? null;
    } else if ("apiKey" in body) {
      try {
        const keys = parseTavilyKeyPoolInput(body.apiKey);
        if (keys === null) {
          patch.apiKeysJson = null;
          patch.apiKey = null;
        } else {
          patch.apiKeysJson = serializeApiKeys(keys);
          patch.apiKey = keys[0] ?? null;
        }
      } catch (error) {
        throw new McpConfigError(error instanceof Error ? error.message : String(error));
      }
    }
    if (Object.keys(patch).length === 0) throw new McpConfigError("Tavily Search 只需设置 API Key 或开关。");
    const updated = database.updateMcpServer(id, patch);
    if (!updated) throw new McpConfigError("MCP 不存在。", 404);
    return updated;
  }

  if (Object.keys(body).length === 1 && "enabled" in body) {
    const updated = database.updateMcpServer(id, { enabled: requiredBoolean(body.enabled, "enabled") });
    if (!updated) throw new McpConfigError("MCP 不存在。", 404);
    return updated;
  }

  const config = parseEditableConfig(body, true);
  const updated = database.updateMcpServer(id, {
    name: config.name ?? current.name,
    endpoint: config.url ?? current.endpoint,
    description: config.description ?? current.description,
    authQueryParam: config.authQueryParam === undefined ? current.authQueryParam : config.authQueryParam,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    briefingSearch: false,
  });
  if (!updated) throw new McpConfigError("MCP 不存在。", 404);
  return updated;
}

export function deleteMcpServer(database: InvestmentDatabase, id: string): void {
  if (isSystemMcp(id)) throw new McpConfigError("Tavily Search 是系统默认 MCP，不能删除。");
  if (!database.deleteMcpServer(id)) throw new McpConfigError("MCP 不存在。", 404);
}

function requireServer(database: InvestmentDatabase, id: string): McpServerRecord {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new McpConfigError("MCP 不存在。", 404);
  const server = database.getMcpServer(id);
  if (!server) throw new McpConfigError("MCP 不存在。", 404);
  return server;
}

function parseEditableConfig(input: unknown, partial: boolean): {
  name?: string;
  url?: string;
  description?: string;
  authQueryParam?: string | null;
  apiKey?: string | null;
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new McpConfigError("MCP 配置必须是 JSON 对象。");
  const body = input as Record<string, unknown>;
  const source = body.config && typeof body.config === "object" && !Array.isArray(body.config)
    ? body.config as Record<string, unknown>
    : body;
  const parsed: {
    name?: string;
    url?: string;
    description?: string;
    authQueryParam?: string | null;
    apiKey?: string | null;
  } = {};
  if (!partial || "name" in source) parsed.name = requiredText(source.name, "name", NAME_LIMIT);
  if (!partial || "url" in source || "endpoint" in source) {
    parsed.url = parseEndpoint(source.url ?? source.endpoint);
  }
  if ("description" in source) parsed.description = optionalText(source.description, DESCRIPTION_LIMIT);
  else if (!partial) parsed.description = "";
  if ("authQueryParam" in source) parsed.authQueryParam = optionalQueryParam(source.authQueryParam);
  else if (!partial) parsed.authQueryParam = null;
  if ("apiKey" in source) parsed.apiKey = optionalSecret(source.apiKey);
  return parsed;
}

function parseEndpoint(value: unknown): string {
  const text = requiredText(value, "url", ENDPOINT_LIMIT);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new McpConfigError("url 必须是 http 或 https 地址。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new McpConfigError("url 必须是 http 或 https 地址。");
  if (url.username || url.password) throw new McpConfigError("请把 API Key 写在 apiKey 字段，不要写进 url。");
  return url.toString();
}

function requiredText(value: unknown, label: string, limit: number): string {
  if (typeof value !== "string") throw new McpConfigError(`${label} 必须是文本。`);
  const text = value.trim();
  if (!text || text.length > limit) throw new McpConfigError(`${label} 需要 1–${limit} 个字符。`);
  return text;
}

function optionalText(value: unknown, limit: number): string {
  if (value == null) return "";
  if (typeof value !== "string") throw new McpConfigError("description 必须是文本。");
  const text = value.trim();
  if (text.length > limit) throw new McpConfigError(`description 不能超过 ${limit} 个字符。`);
  return text;
}

function optionalSecret(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new McpConfigError("apiKey 必须是文本。");
  const text = value.trim();
  if (text.length > KEY_LIMIT) throw new McpConfigError(`apiKey 不能超过 ${KEY_LIMIT} 个字符。`);
  return text;
}

function optionalQueryParam(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(value.trim())) {
    throw new McpConfigError("authQueryParam 只能包含字母、数字、下划线和连字符。");
  }
  return value.trim();
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new McpConfigError(`${label} 必须是布尔值。`);
  return value;
}

function serverHasStoredKey(server: Pick<McpServerRecord, "apiKey" | "apiKeysJson" | "briefingSearch">): boolean {
  if (parseStoredTavilyApiKeys(server.apiKeysJson).length > 0) return true;
  return Boolean(server.apiKey);
}

function serializeApiKeys(keys: string[]): string {
  return JSON.stringify(keys);
}

function parseTavilyKeyPatch(value: unknown): { add?: string[]; removeFingerprints?: string[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpConfigError("tavilyKeyPatch 必须是对象。");
  }
  const body = value as Record<string, unknown>;
  const patch: { add?: string[]; removeFingerprints?: string[] } = {};
  if ("add" in body) {
    if (!Array.isArray(body.add)) throw new McpConfigError("tavilyKeyPatch.add 必须是字符串数组。");
    const add = body.add.map((item, index) => {
      if (typeof item !== "string") throw new McpConfigError(`tavilyKeyPatch.add[${index}] 必须是文本。`);
      const text = item.trim();
      if (!text) throw new McpConfigError(`tavilyKeyPatch.add[${index}] 无效。`);
      return text;
    });
    if (add.length) patch.add = add;
  }
  if ("removeFingerprints" in body) {
    if (!Array.isArray(body.removeFingerprints)) {
      throw new McpConfigError("tavilyKeyPatch.removeFingerprints 必须是字符串数组。");
    }
    const removeFingerprints = body.removeFingerprints.map((item, index) => {
      if (typeof item !== "string") throw new McpConfigError(`removeFingerprints[${index}] 必须是文本。`);
      const text = item.trim();
      if (!/^[a-f0-9]{24}$/.test(text)) throw new McpConfigError(`removeFingerprints[${index}] 无效。`);
      return text;
    });
    if (removeFingerprints.length) patch.removeFingerprints = removeFingerprints;
  }
  if (!patch.add?.length && !patch.removeFingerprints?.length) {
    throw new McpConfigError("tavilyKeyPatch 需要 add 或 removeFingerprints。");
  }
  return patch;
}

function applyTavilyKeyPatch(
  server: McpServerRecord,
  patch: { add?: string[]; removeFingerprints?: string[] },
): string[] {
  const stored = listTavilyKeysFromRecord(server);
  const remove = new Set(patch.removeFingerprints ?? []);
  let keys = stored.filter((key) => !remove.has(tavilyKeyFingerprint(key)));
  if (patch.add?.length) keys = dedupeKeys([...keys, ...patch.add]);
  validateTavilyKeyList(keys);
  return keys;
}

function listTavilyKeysFromRecord(server: Pick<McpServerRecord, "apiKey" | "apiKeysJson">): string[] {
  const fromJson = parseStoredTavilyApiKeys(server.apiKeysJson);
  if (fromJson.length) return fromJson;
  return server.apiKey ? [server.apiKey] : [];
}

function parseApiKeysField(value: unknown): string[] {
  if (!Array.isArray(value)) throw new McpConfigError("apiKeys 必须是字符串数组。");
  const keys = value.map((item, index) => {
    if (typeof item !== "string") throw new McpConfigError(`apiKeys[${index}] 必须是文本。`);
    const text = item.trim();
    if (!text) throw new McpConfigError(`apiKeys[${index}] 无效。`);
    return text;
  });
  try {
    validateTavilyKeyList(keys);
  } catch (error) {
    throw new McpConfigError(error instanceof Error ? error.message : String(error));
  }
  return keys;
}
