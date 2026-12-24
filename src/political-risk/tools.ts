import { riskPresentationParameters, riskPresentationInstructions } from "./presentation.js";
import { Type } from "@sinclair/typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { InvestmentDatabase } from "../storage/database.js";
import type { RiskOrigin } from "./store.js";
import { refreshRiskMarket, searchMarkets } from "./polymarket.js";

export const politicalRiskInstructions = `主动识别可能影响用户持仓、产业链或大盘的尚未落地政治事件（法案、监管、贸易限制、选举、地缘冲突等）。对有可信来源且存在实质下行影响的事件，先调用 list_political_risks 检查是否已有记录，并优先使用已注册的 Polymarket 官方 MCP search_markets 搜索与事件条件及期限吻合的全球预测市场（venue=international），用 get_market 或 get_event 核对条款与截止时间，用 get_prices 和 get_price_history 检查当前概率与历史变化。每日巡检与日报可以用 list_events 主动寻找相关政治事件。结合 get_order_book 检查流动性；没有注册官方 MCP 时使用 search_polymarket。调用 create_political_risk 保存事件、明确不利结果、受影响资产、影响传导机制和来源。没有准确对应的市场时仍可创建，概率留空。政策进程与市场概率分别判断，赔率是市场隐含概率，受流动性和结算口径影响。不要把已经实现的风险作为新预警。工具返回已保存后才告知用户。仅根据事实证据、用户研究目标创建记录。
${riskPresentationInstructions}`;

export const politicalRiskParameters = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 2000 }),
  question: Type.String({ minLength: 1, maxLength: 2000, description: "可验证的政治事件、关键条件和期限" }),
  impact: Type.String({ minLength: 1, maxLength: 2000, description: "不利情景及对资产的因果影响" }),
  severity: Type.Integer({ minimum: 1, maximum: 5, description: "不利情景发生时的影响：1轻微，3中等，5极严重" }),
  sourceUrl: Type.Optional(Type.String({ description: "已查证的可信来源原文链接，无可靠来源时省略" })),
  marketSlug: Type.Optional(Type.String()),
  adverseOutcome: Type.Optional(Type.Union([Type.Literal("Yes"), Type.Literal("No")])),
  affectedAssets: Type.Optional(Type.Array(Type.String(), { maxItems: 30 })),
  presentation: Type.Optional(riskPresentationParameters),
  initialAssessment: Type.Optional(Type.String({ maxLength: 2000, description: "截至当前时间的政治进展、关键未知与下一验证节点" })),
});

export function createPoliticalRiskTools(database: InvestmentDatabase, origin: RiskOrigin): AgentTool<any>[] {
  const result = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }], details: {} });
  return [
    {
      name: "list_political_risks", label: "List political risks",
      description: "查询现有政治风险预警及最新市场概率、影响判断和跟踪记录。创建前检查重复事件。",
      parameters: Type.Object({}),
      async execute() { return result(database.politicalRisks.list().map(risk => {
        const detail = database.politicalRisks.detail(risk);
        return { ...risk, status: detail.status, latestMarket: detail.snapshots[0], narrative: detail.narrative, lastCheckedAt: detail.lastCheckedAt };
      })); },
    },
    {
      name: "search_polymarket", label: "Search Polymarket",
      description: "搜索实际预测市场。核对问题、截止时间及 Yes/No 结算条件；搜索词使用事件英文关键词。",
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 200 }) }),
      async execute(_id, { query }) { return result(await searchMarkets(query)); },
    },
    {
      name: "create_political_risk", label: "Create political risk",
      description: "保存需要提前跟踪的政治风险，自动开始每天新闻跟踪。只有搜索确认的匹配市场才填写 marketSlug；无匹配市场可留空。创建后自动查询市场报价。",
      parameters: politicalRiskParameters,
      async execute(_id, input) {
        const saved = database.politicalRisks.create(input, origin);
        if (saved.created || saved.linked) await refreshRiskMarket(database, saved.risk);
        if (saved.created) {
          database.saveAlert(null, saved.risk.severity >= 4 ? "warning" : "info", "新增政治风险 · " + saved.risk.title, saved.risk.impact);
        }
        return result({ created: saved.created, linked: saved.linked, risk: database.politicalRisks.detail(saved.risk) });
      },
    },
  ];
}
