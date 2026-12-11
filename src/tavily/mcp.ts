import type { McpServerRecord } from "../storage/database.js";
import { createHttpMcpClient, withHttpMcp, type HttpMcpSession } from "../mcp/http-mcp.js";
import { mcpEndpointBase, setMcpAuthKey } from "../mcp/registry.js";
import type { TavilyKeyPool } from "./pool.js";
import { errorMessage, isTavilyKeyRejected, isTavilyToolFailure, shouldPersistKeyRejection } from "./quota.js";

export function attachTavilyKey(server: Pick<McpServerRecord, "endpoint" | "authQueryParam">, apiKey: string): URL {
  const endpoint = mcpEndpointBase(server);
  setMcpAuthKey(endpoint, server.authQueryParam, apiKey);
  return endpoint;
}

export async function withTavilyMcpPool<T>(
  server: McpServerRecord,
  pool: TavilyKeyPool,
  run: (session: HttpMcpSession) => Promise<T>,
  create: (endpoint: URL) => HttpMcpSession = createHttpMcpClient,
  options?: { includeExhausted?: boolean; persistRejection?: boolean },
): Promise<T> {
  const includeExhausted = options?.includeExhausted === true;
  const persistRejection = options?.persistRejection !== false;
  const first = includeExhausted ? pool.pickAnyKey() : pool.pickKey();
  if (!first) throw new Error(includeExhausted ? "没有配置 Tavily API Key。" : "没有可用的 Tavily API Key。");
  const candidates = includeExhausted ? pool.keysForDiagnostics() : pool.keysForRetry(first);
  let lastError = "没有可用的 Tavily API Key。";
  for (const key of candidates) {
    const endpoint = attachTavilyKey(server, key);
    try {
      const result = await withHttpMcp(endpoint, async (session) => {
        const value = await run(session);
        pool.recordUse(key);
        return value;
      }, create);
      return result;
    } catch (error) {
      const message = errorMessage(error);
      if (isTavilyKeyRejected(message)) {
        if (persistRejection && shouldPersistKeyRejection(message)) pool.markExhausted(key);
        lastError = message;
        continue;
      }
      throw error;
    }
  }
  throw new Error(lastError);
}

export async function callTavilyToolWithPool(
  server: McpServerRecord,
  pool: TavilyKeyPool,
  toolName: string,
  args: Record<string, unknown>,
  create?: (endpoint: URL) => HttpMcpSession,
): Promise<{ content: unknown[]; isError?: boolean }> {
  const first = pool.pickKey();
  if (!first) throw new Error("没有可用的 Tavily API Key。");
  const candidates = pool.keysForRetry(first);
  let lastError = "没有可用的 Tavily API Key。";
  for (const key of candidates) {
    const endpoint = attachTavilyKey(server, key);
    try {
      const response = await withHttpMcp(endpoint, (session) => session.callTool(toolName, args), create);
      if (isTavilyToolFailure(response.isError, response.content)) {
        const message = textContent(response.content);
        if (shouldPersistKeyRejection(message)) pool.markExhausted(key);
        lastError = message || "Tavily 调用失败";
        continue;
      }
      pool.recordUse(key);
      return response;
    } catch (error) {
      const message = errorMessage(error);
      if (isTavilyKeyRejected(message)) {
        if (shouldPersistKeyRejection(message)) pool.markExhausted(key);
        lastError = message;
        continue;
      }
      throw error;
    }
  }
  throw new Error(lastError);
}

function textContent(content: unknown[]): string {
  return content
    .filter((item): item is { type: "text"; text: string } => Boolean(
      item && typeof item === "object" && "type" in item && item.type === "text" && "text" in item && typeof item.text === "string",
    ))
    .map((item) => item.text)
    .join("\n");
}