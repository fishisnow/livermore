import { loadEnvFile } from "node:process";
import { projectEnvPath } from "./project-paths.js";
import { parseTavilyKeysFromEnv } from "./tavily/keys.js";

export interface AppConfig {
  provider: string;
  model: string;
  /** OpenAI-compatible base URL for custom providers (e.g. Aliyun MaaS Qwen). */
  apiBaseUrl: string | undefined;
  timezone: string;
  tavilyMcpEnabled: boolean;
  tavilyMcpUrl: string;
  /** 环境变量中的 Tavily Key 池（与库内配置合并，运行时轮询）。 */
  tavilyApiKeys: string[];
  /** 兼容：取 Key 池第一个，供旧逻辑读取。 */
  tavilyApiKey: string | undefined;
  futuPythonExecutable: string;
  futuOpenDHost: string;
  futuOpenDPort: number;
  futuOpenApiAppKey: string | undefined;
  futuOpenApiPrivateKey: string | undefined;
  futuOpenApiPrivateKeyPath: string | undefined;
  futuOpenApiSignAlg: "Ed25519" | "RSA-SHA256";
  searchMaxResults: number;
  tracingEnabled: boolean;
  traceContentEnabled: boolean;
  modelCostInputPerMillion: number | undefined;
  modelCostOutputPerMillion: number | undefined;
  modelCostCurrency: string;
  otlpTraceEndpoint: string;
  phoenixUiUrl: string;
  webPort: number;
  webUiUrl: string;
  feishuAppId: string | undefined;
  feishuAppSecret: string | undefined;
  feishuWebhookUrl: string | undefined;
  wechatWebhookUrl: string | undefined;
  notifyOnSuccess: boolean;
  macosNotificationsEnabled: boolean;
  taskSchedulerEnabled: boolean;
  /** Max ReAct turns for radar「立即检查」agent loop. */
  watchAgentMaxTurns: number;
}

export function loadConfig(env?: NodeJS.ProcessEnv): AppConfig {
  if (!env) loadLocalEnv();
  const source = env ?? process.env;
  const searchMaxResults = Number.parseInt(source.SEARCH_MAX_RESULTS?.trim() || "5", 10);
  if (!Number.isInteger(searchMaxResults) || searchMaxResults < 5 || searchMaxResults > 20) {
    throw new Error("SEARCH_MAX_RESULTS must be an integer between 5 and 20 for Tavily MCP.");
  }
  const tavilyMcpEnabled = booleanValue(source.TAVILY_MCP_ENABLED, true, "TAVILY_MCP_ENABLED");
  const webPort = Number.parseInt(source.LIVERMORE_WEB_PORT?.trim() || "4310", 10);
  if (!Number.isInteger(webPort) || webPort < 1024 || webPort > 65535) {
    throw new Error("LIVERMORE_WEB_PORT must be an integer between 1024 and 65535.");
  }
  const modelCostInputPerMillion = optionalNonNegativeNumber(
    source.MODEL_COST_INPUT_PER_MILLION,
    "MODEL_COST_INPUT_PER_MILLION",
  );
  const modelCostOutputPerMillion = optionalNonNegativeNumber(
    source.MODEL_COST_OUTPUT_PER_MILLION,
    "MODEL_COST_OUTPUT_PER_MILLION",
  );
  if ((modelCostInputPerMillion === undefined) !== (modelCostOutputPerMillion === undefined)) {
    throw new Error("MODEL_COST_INPUT_PER_MILLION and MODEL_COST_OUTPUT_PER_MILLION must be configured together.");
  }
  const modelCostCurrency = (source.MODEL_COST_CURRENCY?.trim() || "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(modelCostCurrency)) {
    throw new Error("MODEL_COST_CURRENCY must be a three-letter currency code such as CNY or USD.");
  }
  const futuOpenDPort = Number.parseInt(source.FUTU_OPEND_PORT?.trim() || "11111", 10);
  if (!Number.isInteger(futuOpenDPort) || futuOpenDPort < 1 || futuOpenDPort > 65535) {
    throw new Error("FUTU_OPEND_PORT must be an integer between 1 and 65535.");
  }
  const futuOpenApiSignAlg = parseFutuOpenApiSignAlg(source.FUTU_OPENAPI_SIGN_ALG);
  const tavilyApiKeys = parseTavilyKeysFromEnv(source);
  const watchAgentMaxTurns = Number.parseInt(source.WATCH_AGENT_MAX_TURNS?.trim() || "32", 10);
  if (!Number.isInteger(watchAgentMaxTurns) || watchAgentMaxTurns < 1 || watchAgentMaxTurns > 128) {
    throw new Error("WATCH_AGENT_MAX_TURNS must be an integer between 1 and 128.");
  }
  const feishuAppId = optional(source.FEISHU_APP_ID);
  const feishuAppSecret = optional(source.FEISHU_APP_SECRET);
  if ((feishuAppId === undefined) !== (feishuAppSecret === undefined)) {
    throw new Error("FEISHU_APP_ID and FEISHU_APP_SECRET must be configured together.");
  }

  return {
    provider: source.PI_PROVIDER?.trim() || "deepseek",
    model: source.PI_MODEL?.trim() || (source.PI_PROVIDER?.trim() === "cursor" ? "auto" : "deepseek-v4-flash"),
    apiBaseUrl: optional(source.PI_BASE_URL),
    timezone: source.APP_TIMEZONE?.trim() || "Asia/Shanghai",
    tavilyMcpEnabled,
    tavilyMcpUrl: source.TAVILY_MCP_URL?.trim() || "https://mcp.tavily.com/mcp/",
    tavilyApiKeys,
    tavilyApiKey: tavilyApiKeys[0],
    futuPythonExecutable: source.FUTU_PYTHON?.trim() || "/usr/bin/python3",
    futuOpenDHost: source.FUTU_OPEND_HOST?.trim() || "127.0.0.1",
    futuOpenDPort,
    futuOpenApiAppKey: optional(source.FUTU_OPENAPI_APP_KEY),
    futuOpenApiPrivateKey: optional(source.FUTU_OPENAPI_PRIVATE_KEY),
    futuOpenApiPrivateKeyPath: optional(source.FUTU_OPENAPI_PRIVATE_KEY_PATH),
    futuOpenApiSignAlg,
    searchMaxResults,
    tracingEnabled: booleanValue(source.TRACING_ENABLED, true, "TRACING_ENABLED"),
    traceContentEnabled: booleanValue(source.TRACE_CONTENT_ENABLED, true, "TRACE_CONTENT_ENABLED"),
    modelCostInputPerMillion,
    modelCostOutputPerMillion,
    modelCostCurrency,
    otlpTraceEndpoint: source.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || "http://localhost:6006/v1/traces",
    phoenixUiUrl: source.PHOENIX_UI_URL?.trim() || "http://localhost:6006",
    webPort,
    webUiUrl: source.LIVERMORE_WEB_UI_URL?.trim() || `http://127.0.0.1:${webPort}`,
    feishuAppId,
    feishuAppSecret,
    feishuWebhookUrl: optional(source.FEISHU_WEBHOOK_URL),
    wechatWebhookUrl: optional(source.WECHAT_WEBHOOK_URL),
    notifyOnSuccess: booleanValue(source.NOTIFY_ON_SUCCESS, true, "NOTIFY_ON_SUCCESS"),
    macosNotificationsEnabled: booleanValue(source.MACOS_NOTIFICATIONS_ENABLED, process.platform === "darwin", "MACOS_NOTIFICATIONS_ENABLED"),
    taskSchedulerEnabled: booleanValue(source.TASK_SCHEDULER_ENABLED, true, "TASK_SCHEDULER_ENABLED"),
    watchAgentMaxTurns,
  };
}

export function loadLocalEnv(): void {
  try {
    loadEnvFile(projectEnvPath);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") throw error;
  }
}

function parseFutuOpenApiSignAlg(value: string | undefined): "Ed25519" | "RSA-SHA256" {
  const normalized = value?.trim() || "Ed25519";
  if (normalized === "Ed25519" || normalized === "RSA-SHA256") return normalized;
  throw new Error("FUTU_OPENAPI_SIGN_ALG must be Ed25519 or RSA-SHA256.");
}

function optional(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function booleanValue(value: string | undefined, fallback: boolean, name: string): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error(`${name} must be true or false.`);
}

function optionalNonNegativeNumber(value: string | undefined, name: string): number | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative number.`);
  }
  return parsed;
}
