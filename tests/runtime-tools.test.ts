import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { InvestmentDatabase } from "../src/storage/database.js";
import { createCustomResearchTask, defaultTaskSettings } from "../src/tasks/task-settings.js";
import { createRuntimeTools, listSkillDescriptors } from "../src/tools/runtime-tools.js";

describe("interactive Agent runtime tools", () => {
  it("exposes local task runs to the Pi conversation", async () => {
    const database = new InvestmentDatabase(":memory:");
    const runId = database.startRun({
      task: "market-briefing",
      mode: "pre-market",
      scheduledAt: "2026-07-23T00:30:00.000Z",
      idempotencyKey: "market:2026-07-23:pre-market",
    });
    database.succeedRun({
      runId,
      reportPath: "/tmp/report.md",
      sourceCount: 4,
      warningCount: 0,
      usage: {
        inputTokens: 120,
        outputTokens: 80,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 10,
        cost: 0.002,
        costCurrency: "CNY",
      },
    });

    const tool = createRuntimeTools(loadConfig({ TAVILY_MCP_ENABLED: "false" }), database)
      .find((item) => item.name === "list_task_runs");
    expect(tool).toBeDefined();
    const result = await tool!.execute("tool-call", { limit: 5 });
    const text = result.content.find((item) => item.type === "text")?.text;
    expect(text).toContain(runId);
    expect(text).toContain('"sourceCount": 4');
    expect(text).toContain('"title": "每日市场简报"');
    database.close();
  });

  it("lists custom research tasks and filters their runs by title", async () => {
    const database = new InvestmentDatabase(":memory:");
    const created = createCustomResearchTask(database, {
      ...defaultTaskSettings("custom-draft"),
      title: "A股主力流入前十",
      enabled: true,
      times: [{ time: "15:30", mode: "research" }],
    });
    const runId = database.startRun({
      task: created.task,
      mode: "research",
      scheduledAt: "2026-12-08T07:30:00.000Z",
      idempotencyKey: `${created.task}:2026-12-08:15:30`,
    });
    database.succeedRun({
      runId,
      reportPath: "/tmp/custom-report.md",
      sourceCount: 6,
      warningCount: 0,
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0,
        costCurrency: "CNY",
      },
    });

    const tools = createRuntimeTools(loadConfig({ TAVILY_MCP_ENABLED: "false" }), database);
    const catalog = await tools.find((item) => item.name === "list_research_tasks")!.execute("tool-call", {});
    const catalogText = catalog.content.find((item) => item.type === "text")?.text ?? "";
    expect(catalogText).toContain("A股主力流入前十");
    expect(catalogText).toContain(created.task);
    expect(catalogText).toContain('"kind": "custom"');

    const byTitle = await tools.find((item) => item.name === "list_task_runs")!.execute("tool-call", {
      task: "A股主力流入前十",
      limit: 5,
    });
    const byTitleText = byTitle.content.find((item) => item.type === "text")?.text ?? "";
    expect(byTitleText).toContain(runId);
    expect(byTitleText).toContain('"title": "A股主力流入前十"');

    const byId = await tools.find((item) => item.name === "list_task_runs")!.execute("tool-call", {
      task: created.task,
      limit: 5,
    });
    expect(byId.content.find((item) => item.type === "text")?.text).toContain(runId);

    const missing = await tools.find((item) => item.name === "list_task_runs")!.execute("tool-call", {
      task: "不存在的研究任务",
    });
    expect("isError" in missing && missing.isError).toBe(true);
    expect(missing.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("list_research_tasks"),
    });
    database.close();
  });

  it("discovers only skills from the explicit Livermore skill root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "livermore-skills-"));
    try {
      const skillDirectory = path.join(root, "market-query");
      await mkdir(skillDirectory);
      await writeFile(path.join(skillDirectory, "SKILL.md"), [
        "---",
        "name: demo-skill",
        "description: Query structured market data.",
        "---",
        "",
        "# Market query",
      ].join("\n"));
      const sentimentDirectory = path.join(root, "sentiment");
      await mkdir(sentimentDirectory);
      await writeFile(path.join(sentimentDirectory, "SKILL.md"), [
        "---",
        "name: futu-comment-sentiment",
        "description: >-",
        "  Summarizes bullish and bearish sentiment",
        "  from Futu community posts.",
        "metadata:",
        "  author: Futu",
        "---",
      ].join("\n"));
      const skills = await listSkillDescriptors(true, root);
      expect(skills).toHaveLength(2);
      expect(skills[0]).toMatchObject({
        name: "demo-skill",
        description: "Query structured market data.",
      });
      expect(skills[1]).toMatchObject({
        name: "futu-comment-sentiment",
        description: "Summarizes bullish and bearish sentiment from Futu community posts.",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("separates Futu quotes from A-share-only East Money fund flow", async () => {
    const database = new InvestmentDatabase(":memory:");
    const tools = createRuntimeTools(loadConfig({}), database);
    expect(tools.find((item) => item.name === "search_investment_web")).toBeUndefined();
    expect(tools.find((item) => item.name === "query_futu_market")).toBeDefined();
    expect(tools.find((item) => item.name === "query_futu_news")).toBeDefined();
    expect(tools.find((item) => item.name === "query_hk_southbound_flow")).toBeDefined();
    expect(tools.find((item) => item.name === "run_futu_cli")).toBeDefined();
    expect(tools.find((item) => item.name === "fetch_futu_skill_content")).toBeDefined();
    const fundFlowTool = tools.find((item) => item.name === "query_a_share_main_fund_flow");
    expect(fundFlowTool).toBeDefined();
    const rankTool = tools.find((item) => item.name === "query_a_share_main_fund_flow_rank");
    expect(rankTool).toBeDefined();
    const invalidRank = await rankTool!.execute("tool-call", { direction: "sideways" });
    expect("isError" in invalidRank && invalidRank.isError).toBe(true);
    const result = await fundFlowTool!.execute("tool-call", { symbols: ["HK00700"] });
    expect("isError" in result && result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Only mainland"),
    });
    database.close();
  });
});
