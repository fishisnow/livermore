import type { InvestmentDatabase } from "../storage/database.js";
import { getTaskSettings, saveTaskSettings } from "../tasks/task-settings.js";
import { portfolioRiskInstructions } from "./risk-instructions.js";
import { researchId, researchPrompt } from "./research.js";

export function setupPortfolioTasks(db: InvestmentDatabase) {
  const risk = getTaskSettings(db, "portfolio-risk-check");
  if (risk.prompt.includes("操作建议只能是买入、持有或卖出") || risk.prompt.includes("使用本轮快照，不重新取价")) {
    saveTaskSettings(db, risk.task, { ...risk, prompt: portfolioRiskInstructions });
  }
  const existing = db.getCustomTask(researchId);
  if (existing) {
    const settings = getTaskSettings(db, researchId);
    if (settings.prompt.includes("系统按基准收盘价上下一个 ATR")) {
      saveTaskSettings(db, researchId, { ...settings, title: existing.title, prompt: researchPrompt });
    }
  } else if (!db.getTaskConfiguration(researchId)) {
    db.createCustomTask(researchId, "持仓投研跟踪", {
      task: researchId, enabled: risk.enabled, timezone: "Asia/Shanghai",
      weekdays: [1,2,3,4,5], times: [{ time: "16:30", mode: "research" }], prompt: researchPrompt,
    });
  }
}
