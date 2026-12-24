import { it, expect, vi } from "vitest";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.js";
import { InvestmentDatabase } from "../src/storage/database.js";
import { createCustomResearchTask, defaultTaskSettings } from "../src/tasks/task-settings.js";
import { runCustomTask } from "../src/tasks/run-custom-task.js";
import { reportOutputBlocks } from "../src/tasks/report-charts.js";
import * as agents from "../src/agent/create-investment-agent.js";

const model = { id: "test", provider: "test", api: "test", baseUrl: "", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;

function assistantResponse(content: AssistantMessage["content"], stopReason: "stop" | "toolUse") {
  const message: AssistantMessage = { role: "assistant", content, api: "test", provider: "test", model: "test", timestamp: Date.now(), stopReason, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: message });
  stream.push({ type: "done", reason: stopReason, message });
  stream.end();
  return stream;
}

it("runs a new research task through Pi, persists a report and posts to the local inbox", async () => {
  const db = new InvestmentDatabase(":memory:");
  const task = createCustomResearchTask(db, { ...defaultTaskSettings("custom-draft"), title: "测试研究", prompt: "请执行测试研究，检查当前时间 {{localNow}} 并输出简短研究报告。" });
  const directory = await mkdtemp(path.join(tmpdir(), "livermore-custom-run-"));
  let received = "";
  const agent = new Agent({ initialState: { model }, streamFn: (_model, context) => {
    received = JSON.stringify(context);
    return assistantResponse([{ type: "text", text: "## 研究总结\n\n本地测试报告，不是真实行情。" }], "stop");
  } });
  try {
    const result = await runCustomTask({ task: task.task as `custom-${string}`, config: loadConfig({ TRACING_ENABLED: "false", MACOS_NOTIFICATIONS_ENABLED: "false" }), database: db, reportDirectory: directory, createAgent: async () => agent });
    expect(received).not.toContain("{{localNow}}");
    expect(db.getRun(result.runId!)?.status).toBe("succeeded");
    expect(await readFile(result.reportPath, "utf8")).toContain("研究总结");
    expect(db.listAlerts()[0]).toMatchObject({ title: "Livermore 研究完成：测试研究", runId: result.runId });
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

it("persists charts from a scheduled research run and restores their Markdown placement", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "livermore-custom-charts-"));
  const filename = path.join(directory, "test.db");
  const db = new InvestmentDatabase(filename);
  const task = createCustomResearchTask(db, { ...defaultTaskSettings("custom-draft"), title: "图表测试" });
  const args = {
    kind: "line", title: "走势", xKey: "date",
    series: [{ key: "index", label: "指数" }], rows: [{ date: "12/18", index: 100 }, { date: "12/21", index: null }],
  };
  const factory = vi.spyOn(agents, "createInvestmentAgent").mockImplementation(async (_config, options) => {
    expect(options?.systemPromptAppend).toContain("最终 Markdown 的插图位置");
    return new Agent({ initialState: { model, tools: options?.tools ?? [] }, streamFn: (_model, context) => {
      const results = context.messages.filter(message => message.role === "toolResult");
      if (!results.length) return assistantResponse([
        { type: "toolCall", id: "line", name: "render_chat_chart", arguments: args },
        { type: "toolCall", id: "bar", name: "render_chat_chart", arguments: { ...args, kind: "bar", title: "分项" } },
      ], "toolUse");
      const markers = results.map(result => result.content.find(part => part.type === "text")?.text.split("\n").at(-1));
      expect(markers.every(marker => marker?.startsWith("<!-- livermore-chart:"))).toBe(true);
      return assistantResponse([{ type: "text", text: `## 本轮研究\n\n${markers[1]}\n\n走势如下。\n\n${markers[0]}\n\n${markers[0]}\n\n## 结论` }], "stop");
    } });
  });
  try {
    const result = await runCustomTask({ task: task.task as `custom-${string}`, config: loadConfig({ TRACING_ENABLED: "false", MACOS_NOTIFICATIONS_ENABLED: "false" }), database: db, reportDirectory: directory, scheduledSlot: "charts-fixture-slot" });
    const runId = result.runId!;
    expect(db.listAlerts()[0]?.body).not.toContain("livermore-chart:");
    const reopened = new InvestmentDatabase(filename);
    try {
      const charts = reopened.getReportCharts(runId, result.reportPath);
      expect(charts.map(chart => chart.title)).toEqual(["走势", "分项"]);
      expect(charts[0]?.rows[1]?.index).toBeNull();
      expect(reopened.getReportCharts(runId, "other-report.md")).toEqual([]);
      const blocks = reportOutputBlocks(await readFile(result.reportPath, "utf8"), charts);
      expect(blocks.map(block => block.type === "markdown" ? block.text.trim() : block.title)).toEqual([
        "## 本轮研究", "分项", "走势如下。", "走势", "## 结论",
      ]);
      expect(reportOutputBlocks("## 无插图标记", charts).slice(1)).toEqual(charts);
    } finally { reopened.close(); }
  } finally { factory.mockRestore(); db.close(); await rm(directory, { recursive: true, force: true }); }
});
