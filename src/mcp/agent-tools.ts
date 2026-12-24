import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AppConfig } from "../config.js";
import type { InvestmentDatabase, McpServerRecord, McpToolRecord } from "../storage/database.js";
import { applyProbeUsageToPool, currentTavilyPoolMonth, getTavilyKeyPool, listConfiguredTavilyKeys, listTavilyKeysFromSources } from "../tavily/pool.js";
import { errorMessage } from "../tavily/quota.js";
import { callTavilyToolWithPool, withTavilyMcpPool } from "../tavily/mcp.js";
import { formatTavilyKeyProbeSummary, probeTavilyKeys } from "../tavily/probe.js";
import { withHttpMcp, type HttpMcpSession, type HttpMcpToolDescriptor } from "./http-mcp.js";
import { mcpEndpoint, McpConfigError, SYSTEM_TAVILY_ID } from "./registry.js";

const RESERVED_TOOL_NAMES = new Set([
  "list_research_tasks",
  "list_task_runs",
  "list_portfolio_positions",
  "get_task_run",
  "read_investment_watch",
  "query_a_share_main_fund_flow",
  "query_a_share_main_fund_flow_rank",
  "query_futu_market",
  "query_futu_news",
  "query_hk_southbound_flow",
  "run_futu_cli",
  "fetch_futu_skill_content",
  "list_available_skills",
  "read_skill",
  "save_research_report",
  "render_chat_chart",
  "query_market_daily_history",
]);

export interface McpAgentToolsOptions {
  database: InvestmentDatabase;
  config: AppConfig;
}

export function createMcpAgentTools(servers: readonly McpServerRecord[], options?: McpAgentToolsOptions): AgentTool<any>[] {
  const used = new Set<string>(RESERVED_TOOL_NAMES);
  const tools: AgentTool<any>[] = [];
  for (const server of servers) {
    if (!server.enabled) continue;
    for (const tool of server.tools) {
      const name = uniqueToolName(server, tool.name, used);
      tools.push({
        name,
        label: tool.name,
        description: `${server.name}: ${tool.description || tool.name}`,
        parameters: objectSchema(tool.inputSchema),
        async execute(_id, params) {
          try {
            const args = params && typeof params === "object" ? params as Record<string, unknown> : {};
            const text = server.id === SYSTEM_TAVILY_ID && options
              ? (await callTavilyToolWithPool(
                server,
                getTavilyKeyPool(options.database, options.config),
                tool.name,
                args,
              ).then((result) => {
                if (result.isError) throw new Error(textContent(result.content) || `${tool.name} failed`);
                return textContent(result.content).slice(0, 20_000);
              }))
              : await withHttpMcp(mcpEndpoint(server), async (session) => {
                const result = await session.callTool(tool.name, args);
                if (result.isError) throw new Error(textContent(result.content) || `${tool.name} failed`);
                return textContent(result.content).slice(0, 20_000);
              });
            return { content: [{ type: "text" as const, text }], details: {} };
          } catch (error) {
            return {
              content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
              details: {},
              isError: true,
            };
          }
        },
      });
    }
  }
  return tools;
}

export interface McpRefreshOutcome {
  server: McpServerRecord;
  tavilyKeyProbe?: import("../tavily/probe.js").TavilyKeyProbeReport;
}

export async function refreshMcpServerTools(
  database: InvestmentDatabase,
  id: string,
  open?: (endpoint: URL) => HttpMcpSession,
  config?: AppConfig,
): Promise<McpRefreshOutcome> {
  const server = database.getMcpServer(id);
  if (!server) throw new McpConfigError("MCP 不存在。", 404);
  const tavilyPool = config && server.id === SYSTEM_TAVILY_ID ? getTavilyKeyPool(database, config) : null;
  const tavilyKeys = server.id === SYSTEM_TAVILY_ID
    ? (config ? listConfiguredTavilyKeys(database, config) : listTavilyKeysFromSources(undefined, server))
    : [];
  const tavilyKeysConfigured = server.id === SYSTEM_TAVILY_ID ? tavilyKeys.length > 0 : Boolean(server.apiKey);
  if (server.briefingSearch && !tavilyKeysConfigured) {
    database.updateMcpServer(id, { lastError: "填写 API Key 后再检测工具。" });
    throw new McpConfigError("填写 API Key 后再检测工具。", 400);
  }
  try {
    let tavilyKeyProbe: McpRefreshOutcome["tavilyKeyProbe"];
    const tavilyMonth = config ? currentTavilyPoolMonth(config.timezone) : currentTavilyPoolMonth("UTC");
    if (server.id === SYSTEM_TAVILY_ID && tavilyKeys.length > 0) {
      tavilyKeyProbe = await probeTavilyKeys(server, tavilyKeys, {
        ...(open ? { open } : {}),
        isPoolExhausted: (fingerprint) => database.isTavilyKeyExhausted(fingerprint, tavilyMonth),
      });
      if (tavilyPool) applyProbeUsageToPool(tavilyPool, tavilyKeys, tavilyKeyProbe);
    }
    const discover = (session: HttpMcpSession) => session.listToolDescriptors();
    let discovered: HttpMcpToolDescriptor[] = [];
    let discoverError: string | null = null;
    try {
      discovered = server.id === SYSTEM_TAVILY_ID && tavilyPool
        ? await withTavilyMcpPool(server, tavilyPool, discover, open, { includeExhausted: true, persistRejection: false })
        : await withHttpMcp(
          mcpEndpoint(server),
          discover,
          ...(open ? [open] as const : []),
        );
    } catch (error) {
      if (server.id === SYSTEM_TAVILY_ID && tavilyKeyProbe) {
        discoverError = errorMessage(error);
      } else {
        throw error;
      }
    }
    if (tavilyPool && tavilyKeyProbe) applyProbeUsageToPool(tavilyPool, tavilyKeys, tavilyKeyProbe);
    const tools = discovered.slice(0, 50).map((tool: HttpMcpToolDescriptor) => normalizeDiscoveredTool(tool));
    const probeNote = tavilyKeyProbe ? formatTavilyKeyProbeSummary(tavilyKeyProbe) : null;
    const probePartial = tavilyKeyProbe && tavilyKeyProbe.available < tavilyKeyProbe.total ? probeNote : null;
    let lastError: string | null = null;
    if (discoverError) {
      lastError = probeNote ? `${probeNote}；工具登记：${discoverError}` : discoverError;
    } else if (discovered.length > 50) {
      lastError = probePartial ? `${probePartial} 只登记了前 50 个工具。` : "只登记了前 50 个工具。";
    } else {
      lastError = probePartial;
    }
    const updated = database.updateMcpServer(id, { tools, lastError });
    if (!updated) throw new McpConfigError("MCP 不存在。", 404);
    return { server: updated, ...(tavilyKeyProbe ? { tavilyKeyProbe } : {}) };
  } catch (error) {
    if (error instanceof McpConfigError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    database.updateMcpServer(id, { lastError: message });
    throw new McpConfigError(message, 502);
  }
}

function normalizeDiscoveredTool(tool: { name: string; description: string; inputSchema: Record<string, unknown> }): McpToolRecord {
  return {
    name: tool.name.slice(0, 120),
    description: tool.description.slice(0, 500),
    inputSchema: objectSchema(tool.inputSchema),
    enabled: true,
  };
}

function objectSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (schema.type === "object" || schema.properties) return schema;
  return { type: "object", properties: {} };
}

function uniqueToolName(server: McpServerRecord, toolName: string, used: Set<string>): string {
  const base = sanitizeToolName(toolName);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  const prefix = sanitizeToolName(server.name).slice(0, 24) || "mcp";
  let candidate = `${prefix}_${base}`.slice(0, 80);
  let suffix = 2;
  while (used.has(candidate)) candidate = `${prefix}_${base}_${suffix++}`.slice(0, 80);
  used.add(candidate);
  return candidate;
}

function sanitizeToolName(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+/, "").slice(0, 80);
  return /^[A-Za-z]/.test(sanitized) ? sanitized : `mcp_${sanitized || "tool"}`;
}

function textContent(content: unknown[]): string {
  return content
    .filter((item): item is { type: "text"; text: string } => Boolean(
      item && typeof item === "object" && "type" in item && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string",
    ))
    .map((item) => item.text)
    .join("\n");
}
