import { Type } from "@sinclair/typebox";

export interface RiskMilestone {
  title: string;
  status: "completed" | "current" | "upcoming" | "uncertain";
  date?: string;
  note?: string;
  sourceUrl?: string;
}

export interface RiskAssetImpact {
  asset: string;
  direction: "negative" | "positive" | "mixed" | "uncertain";
  reason: string;
}

export interface RiskPresentation {
  shortTitle?: string;
  summary?: string;
  milestones?: RiskMilestone[];
  assetImpacts?: RiskAssetImpact[];
  marketRelationship?: string;
}

export const riskPresentationParameters = Type.Object({
  shortTitle: Type.Optional(Type.String({ maxLength: 36, description: "页面短标题，保留核心事件名称" })),
  summary: Type.Optional(Type.String({ maxLength: 240, description: "当前状态、关键变动及下一验证节点，简短易扫读" })),
  milestones: Type.Optional(Type.Array(Type.Object({
    title: Type.String({ maxLength: 60 }),
    status: Type.Union([Type.Literal("completed"), Type.Literal("current"), Type.Literal("upcoming"), Type.Literal("uncertain")]),
    date: Type.Optional(Type.String({ maxLength: 60, description: "已核实日期或预期时间，未知则省略" })),
    note: Type.Optional(Type.String({ maxLength: 240 })),
    sourceUrl: Type.Optional(Type.String()),
  }), { maxItems: 12 })),
  assetImpacts: Type.Optional(Type.Array(Type.Object({
    asset: Type.String({ maxLength: 60 }),
    direction: Type.Union([Type.Literal("negative"), Type.Literal("positive"), Type.Literal("mixed"), Type.Literal("uncertain")]),
    reason: Type.String({ maxLength: 240 }),
  }), { maxItems: 20 })),
  marketRelationship: Type.Optional(Type.String({ maxLength: 500, description: "预测市场结算条件与实际投资风险是否一致，差异及限制" })),
});

export const riskPresentationInstructions = "生成 presentation 字段：shortTitle 用简短事件名；summary 用不超过240字概括当前进程和下一节点；milestones 按真实政治进程排序，标明已证实完成、当前、未到和不确定，保留日期及可靠来源；assetImpacts 按相关资产逐条标明条件性利空、利好、混合或未知及因果依据，优先用户持仓，只列实质相关资产；marketRelationship 明确市场结算条件与真正投资风险的对应关系及差异。不要将尚未确认的节点写成已经发生。";

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

export function parseRiskPresentation(raw: unknown): RiskPresentation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const result: RiskPresentation = {};
  const shortTitle = text(value.shortTitle, 36);
  const summary = text(value.summary, 240);
  const marketRelationship = text(value.marketRelationship, 500);
  if (shortTitle) result.shortTitle = shortTitle;
  if (summary) result.summary = summary;
  if (marketRelationship) result.marketRelationship = marketRelationship;
  if (Array.isArray(value.milestones)) {
    const milestones = value.milestones.flatMap(item => {
      if (!item || typeof item !== "object") return [];
      const title = text(item.title, 60);
      const status = item.status as RiskMilestone["status"];
      if (!title || !["completed", "current", "upcoming", "uncertain"].includes(status)) return [];
      const date = text(item.date, 60);
      const note = text(item.note, 240);
      const sourceUrl = text(item.sourceUrl, 1000);
      return [{ title, status, ...(date ? { date } : {}), ...(note ? { note } : {}),
        ...(/^https?:\/\//i.test(sourceUrl) ? { sourceUrl } : {}) }];
    }).slice(0, 12);
    if (milestones.length) result.milestones = milestones;
  }
  if (Array.isArray(value.assetImpacts)) {
    const assetImpacts = value.assetImpacts.flatMap(item => {
      if (!item || typeof item !== "object") return [];
      const asset = text(item.asset, 60);
      const reason = text(item.reason, 240);
      const direction = item.direction as RiskAssetImpact["direction"];
      return asset && reason && ["negative", "positive", "mixed", "uncertain"].includes(direction)
        ? [{ asset, reason, direction }] : [];
    }).slice(0, 20);
    if (assetImpacts.length) result.assetImpacts = assetImpacts;
  }
  return Object.keys(result).length ? result : undefined;
}
