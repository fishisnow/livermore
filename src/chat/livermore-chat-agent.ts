import { createPoliticalRiskTools, politicalRiskInstructions } from "../political-risk/tools.js";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createInvestmentAgent } from "../agent/create-investment-agent.js";
import type { AppConfig } from "../config.js";
import type { InvestmentDatabase } from "../storage/database.js";
import { createRuntimeTools } from "../tools/runtime-tools.js";
import { createMcpAgentTools } from "../mcp/agent-tools.js";
import { enableChatCompaction } from "./compaction.js";
import { createChatMarketHistoryTool, createRenderChatChartTool, proactiveChartInstructions } from "../tools/chart-tools.js";

const chartInstructions = `把图表作为回复的一种表达方式。${proactiveChartInstructions}自行选择图表形式和在回复中的位置，用正文说明图中的重点。`;

export async function createLivermoreChatAgent(
  config: AppConfig,
  database: InvestmentDatabase,
  surface: "Agent Web" | "飞书",
): Promise<Agent> {
  const agent = await createInvestmentAgent(config, {
    tools: [
      ...createPoliticalRiskTools(database, "chat"),
      ...createRuntimeTools(config, database),
      ...(surface === "Agent Web" ? [createChatMarketHistoryTool(config), createRenderChatChartTool()] : []),
      ...createMcpAgentTools(database.listMcpServers(), { database, config }),
    ],
    systemPromptAppend: `你正在 Livermore 的${surface}会话中与用户持续对话。

${politicalRiskInstructions}

你可以使用只读工具查询本机的定时任务、运行结果和研究报告。研究任务页里配置的内置任务和用户自建研究任务都属于本地定时任务：先用 list_research_tasks 对照任务名称与 id，再用 list_task_runs / get_task_run 读取运行记录与报告；list_task_runs 的 task 参数可传任务 id，也可直接传任务中文名。不要把自建研究任务当成系统外任务，也不要向用户索要 UUID。能力账本里已开启的 MCP，对整个 Livermore 生效，工具以服务器登记的原名提供；未开启时不要声称可以调用它们。日报网页搜索使用系统默认的 Tavily Search（需已填写 API Key）。查询 A 股或港股的最新价、当日涨跌、RSI、MACD 时使用 query_futu_market；只有查询指定 A 股主力净流入与超大单等资金流向明细时才使用 query_a_share_main_fund_flow（东方财富数据中心）。查询沪深 A 股全市场今日主力净流入或净流出排名时使用 query_a_share_main_fund_flow_rank，金额单位是元，排名中的价格不能代替 Futu 行情。查询指定港股当日或最近一日南向净买入金额与股数时使用 query_hk_southbound_flow，金额单位是元；该接口只返回净额，正数为净流入、负数为净流出，不能把通道合计或 A 股主力资金当成个股南向。“可用 Skills”只指安装在本项目 skills/ 目录、且能由 list_available_skills 返回的技能，不得把全局 Codex 技能或模板声称为 Livermore 已加载技能。用户要求使用已安装 skill 时，先列出并读取相关 skill，再按照其中与投资研究、安全边界一致的流程工作。富途研究技能包括 futu-quote、futu-news-search、futu-stock-digest、futu-comment-sentiment、futu-unusual-technical-signal-alerts、futu-unusual-capital-flows、futu-unusual-derivatives-activity。读取这些 skill 后，行情、K 线、资金和异动用 run_futu_cli 执行只读 futu 命令；资讯、解读和社区情绪用 fetch_futu_skill_content 访问 /news_search 或 /stock_feed。skill 参考文件用 read_skill 的 file 参数读取。不要执行下单、改单、撤单、登录或自选股写入。若 futu 未登录，说明需要在本机执行 futu auth login。

回答任务状态时以本地工具返回为准，说明运行时间、状态和信息新鲜度。追问已跟踪的标的或主题时，先用 read_investment_watch 查雷达基线、近期 Signal 与末次检查状态，再判断需要补查哪些证据。空结果表示没有匹配记录。深入估值或讨论交易条件、仓位执行时，按需读取 investment-analysis 技能。${surface === "Agent Web" ? `\n\n${chartInstructions}` : ""}`,
  });
  enableChatCompaction(agent, {
    persist(checkpoint) {
      if (agent.sessionId) database.setChatCompaction(agent.sessionId, checkpoint);
    },
  });
  return agent;
}

export function finalAssistantText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    return content.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const value = item as { type?: unknown; text?: unknown };
      return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
    }).join("\n").trim();
  }
  return "";
}
