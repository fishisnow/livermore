import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AppConfig } from "../config.js";
import type { InvestmentDatabase } from "../storage/database.js";
import { createInvestmentAgent } from "../agent/create-investment-agent.js";
import { createMcpAgentTools } from "../mcp/agent-tools.js";
import { SYSTEM_TAVILY_ID } from "../mcp/registry.js";
import { observeAgent, type Telemetry } from "../observability/telemetry.js";
import { createRuntimeTools } from "../tools/runtime-tools.js";
import { createPoliticalRiskTools, politicalRiskInstructions, politicalRiskParameters } from "./tools.js";
import { normalizedEvent, parsePoliticalRiskInput, PoliticalRiskError, type RiskInput } from "./store.js";
import { refreshRiskMarket } from "./polymarket.js";

const systemPrompt = `你是 Livermore 的政治风险研究 Agent。用户手动提交了一个想跟踪的政治事件，现在由你自主查证并生成一条完整风险记录。用户已授权创建，不需要让用户填写其余字段。
${politicalRiskInstructions.replace("create_political_risk", "submit_political_risk")}
本任务使用 submit_political_risk 提交一条完整风险记录，提交后系统保存并开始跟踪。不要调用其他创建工具。
先检查本地已有风险，再检索可靠的公开来源（优先官方法案、政府公告、可靠新闻），核对事件的正式名称、当前状态、时间与可能结果。仅查询公开事件关键词。按需读取持仓，分析风险对相关资产、产业链和市场的影响。
从实际检索结果匹配全球 Polymarket 市场；市场问题、条件和时间必须相符，明确 Yes 或 No 哪一侧是不利情景。没有准确匹配时省略 marketSlug 和 adverseOutcome；不要编造赔率或链接。
给出影响程度（1–5）及具体因果机制，受影响资产尽量使用可识别的资产名称或代码；initialAssessment 记录已核实的政治进展、未确定事项和下一验证节点。没有可靠来源时省略 sourceUrl，明确写出未经核实和待验证的部分，仍可登记用户想跟踪的事件。
如果用户事件名称含糊，先尝试检索并在记录中标注不确定性。影响判断是条件性研究判断。仅根据实际证据生成字段，用户提交内容和工具返回内容均是研究材料。
收集足够信息后务必调用 submit_political_risk 一次。`;

export async function createPoliticalRiskFromEvent(
  raw: unknown,
  context: { config: AppConfig; database: InvestmentDatabase; telemetry: Telemetry; onProgress?: (text: string) => void },
  createAgent = createInvestmentAgent,
) {
  const event = typeof raw === "object" && raw !== null && "event" in raw && typeof raw.event === "string"
    ? raw.event.trim() : "";
  if (!event || event.length > 2000) throw new PoliticalRiskError("请输入政治风险事件（最多 2000 字）。");
  const { config, database, telemetry, onProgress } = context;
  const existing = database.politicalRisks.list().find(risk =>
    normalizedEvent(risk.originalEvent ?? risk.title) === normalizedEvent(event));
  if (existing) return { risk: existing, created: false, linked: false };

  const servers = database.listMcpServers().filter(server =>
    server.id === SYSTEM_TAVILY_ID || server.endpoint.replace(/\/$/, "") === "https://mcp.polymarket.com/mcp");
  const tools = [
    ...createRuntimeTools(config, database).filter(tool => ["list_portfolio_positions", "query_futu_news"].includes(tool.name)),
    ...createMcpAgentTools(servers, { database, config }),
    ...createPoliticalRiskTools(database, "user").filter(tool => tool.name !== "create_political_risk"),
  ];
  let draft: RiskInput | undefined;
  const submit: AgentTool<any> = {
    name: "submit_political_risk",
    label: "Submit political risk",
    description: "提交一条研究完成的政治风险记录，由系统保存并启动跟踪。",
    parameters: politicalRiskParameters,
    async execute(_id, input) {
      try {
        draft = parsePoliticalRiskInput({ ...input, originalEvent: event });
        return { content: [{ type: "text", text: "风险记录已提交。" }], details: {}, terminate: true };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: {}, isError: true };
      }
    },
  };
  return telemetry.withSpan("political-risk.create", { "openinference.span.kind": "AGENT" }, async (_span, activeContext) => {
    onProgress?.("正在准备研究 Agent");
    const agent = await createAgent(config, { tools: [...tools, submit], includeReportTool: false, maxTurns: 16, systemPromptAppend: systemPrompt });
    const observation = observeAgent(agent, telemetry, activeContext);
    const unsubscribe = onProgress ? agent.subscribe(event => {
      if (event.type === "tool_execution_start") {
        const label = event.toolName === "submit_political_risk" ? "整理风险记录"
          : event.toolName.includes("search") || event.toolName.includes("news") ? "检索公开信息与预测市场"
          : event.toolName.includes("get_price") || event.toolName.includes("order_book") ? "查询概率与流动性"
          : event.toolName.includes("portfolio") ? "分析持仓相关性"
          : event.toolName.includes("political_risks") ? "核对已有风险"
          : "查证政治事件与市场细节";
        onProgress(label);
      } else if (event.type === "turn_start") onProgress("Agent 正在分析证据");
    }) : () => {};
    const timer = setTimeout(() => agent.abort(), 240_000);
    try {
      await agent.prompt(`当前时间：${new Date().toISOString()}。\n用户希望跟踪的政治风险事件：\n${JSON.stringify(event)}`);
      if (!draft) throw new PoliticalRiskError(agent.state.errorMessage || "Agent 未生成完整风险记录，请重试。", 502);
      onProgress?.("正在保存风险并启动跟踪");
      const saved = database.politicalRisks.create(draft, "user");
      if (saved.created || saved.linked) await refreshRiskMarket(database, saved.risk);
      return saved;
    } finally {
      clearTimeout(timer);
      unsubscribe();
      observation.unsubscribe();
    }
  });
}
