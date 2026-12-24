import { describe, it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { Agent } from "@earendil-works/pi-agent-core";
import { InvestmentDatabase } from "../src/storage/database.js";
import { PersistentChatSessions, stampChatTurnDuration, transcriptBeforeUserTurn, visibleChatMessages } from "../src/chat/persistent-sessions.js";
import { createRenderChatChartTool } from "../src/tools/chart-tools.js";

describe("durable chat history", () => {
  it("replays validated charts between Markdown blocks in tool-result order", async () => {
    const tool = createRenderChatChartTool();
    const args = {
      kind: "line", title: "指数对比", subtitle: "基准 = 100", xKey: "date",
      series: [{ key: "sp500", label: "标普 500" }, { key: "nasdaq", label: "纳斯达克" }],
      rows: [{ date: "12/18", sp500: 100, nasdaq: 100 }, { date: "12/21", sp500: null }, { date: "12/22", sp500: 101, nasdaq: 0 }],
    };
    const first = await tool.execute("first", args);
    const second = await tool.execute("second", { ...args, kind: "bar", title: "分项对比" });
    expect(first.details.chart.rows[1]).toEqual({ date: "12/21", sp500: null, nasdaq: null });
    expect(first.details.chart.rows[2]?.nasdaq).toBe(0);
    const db = new InvestmentDatabase(":memory:");
    try {
      const session = db.createChat();
      db.saveChat(session.id, [
        { role: "user", content: "画图" },
        { role: "assistant", content: [{ type: "text", text: "先看两张图。" }] },
        { role: "toolResult", toolName: tool.name, toolCallId: "first", isError: false, ...first },
        { role: "toolResult", toolName: tool.name, toolCallId: "invalid", isError: true, ...first },
        { role: "toolResult", toolName: tool.name, toolCallId: "second", isError: false, ...second },
        { role: "assistant", content: [{ type: "text", text: "接着看结论。" }] },
        { role: "user", content: "只要图" },
        { role: "toolResult", toolName: tool.name, toolCallId: "chart-only", isError: false, ...await tool.execute("chart-only", args) },
      ], "idle");
      const visible = visibleChatMessages(db.getChat(session.id)!.messages);
      expect(visible[1]).toMatchObject({
        text: "先看两张图。\n\n接着看结论。",
        blocks: [
          { type: "markdown", text: "先看两张图。" }, first.details.chart, second.details.chart,
          { type: "markdown", text: "接着看结论。" },
        ],
      });
      expect(visible[3]).toMatchObject({ text: "", blocks: [{ type: "chart", title: args.title }] });
      await expect(tool.execute("bad-value", { ...args, rows: [{ date: "12/18", sp500: "100" }] })).rejects.toThrow("finite number or null");
      await expect(tool.execute("all-missing", { ...args, rows: [{ date: "12/18", sp500: null }] })).rejects.toThrow("at least one numeric value");
      await expect(tool.execute("duplicate", { ...args, rows: [args.rows[0], args.rows[0]] })).rejects.toThrow("Duplicate chart category");
    } finally { db.close(); }
  });

  it("keeps previous conversations and tool context across database and agent restarts", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "livermore-history-"));
    const filename = path.join(directory, "test.db");
    const transcript = [{ role: "user", content: "记住：测试代号 alpha", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "已记住" }, { type: "toolCall", id: "1", name: "read", arguments: {} }], timestamp: 2 }, { role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "工具上下文" }] }];
    let db = new InvestmentDatabase(filename);
    const chat = db.createChat(); db.saveChat(chat.id, transcript, "idle");
    const next = db.createChat(); expect(next.id).not.toBe(chat.id);
    db.close(); db = new InvestmentDatabase(filename);
    try {
      expect(db.listChats()).toHaveLength(2);
      const fake = { state: { messages: [] }, abort: vi.fn(), waitForIdle: async () => {} } as unknown as Agent;
      const manager = new PersistentChatSessions(db, async () => fake);
      const restored = await manager.acquire(chat.id);
      expect(restored.state.messages).toEqual(transcript);
      expect(restored.sessionId).toBe(chat.id);
      expect(visibleChatMessages(transcript)).toEqual([
        { role: "user", text: "记住：测试代号 alpha", error: null, thinking: null, tools: null, durationMs: null },
        { role: "assistant", text: "已记住", error: null, thinking: null, tools: ["read"], durationMs: 1 },
      ]);
      const withProcess = [
        { role: "user", content: "查一下任务", timestamp: 1 },
        { role: "assistant", content: [{ type: "thinking", thinking: "先列研究任务。" }, { type: "toolCall", id: "1", name: "list_research_tasks", arguments: {} }], timestamp: 2 },
        { role: "toolResult", toolCallId: "1", toolName: "list_research_tasks", content: [{ type: "text", text: "[]" }] },
        { role: "assistant", content: [{ type: "thinking", thinking: "再读运行记录。" }, { type: "text", text: "最近没有运行。" }], timestamp: 3 },
      ];
      expect(visibleChatMessages(withProcess)).toEqual([
        { role: "user", text: "查一下任务", error: null, thinking: null, tools: null, durationMs: null },
        {
          role: "assistant",
          text: "最近没有运行。",
          error: null,
          thinking: "先列研究任务。再读运行记录。",
          tools: ["list_research_tasks"],
          durationMs: 2,
        },
      ]);
      const interrupted = stampChatTurnDuration([
        { role: "user", content: "查持仓", timestamp: 10 },
        { role: "assistant", content: [{ type: "thinking", thinking: "先读持仓。" }, { type: "toolCall", id: "1", name: "list_portfolio_positions", arguments: {} }], timestamp: 11 },
        { role: "toolResult", toolCallId: "1", toolName: "list_portfolio_positions", content: [{ type: "text", text: "[]" }], timestamp: 18 },
        { role: "assistant", content: [], errorMessage: "This operation was aborted", timestamp: 20 },
      ], 9400);
      expect(visibleChatMessages(interrupted)).toEqual([
        { role: "user", text: "查持仓", error: null, thinking: null, tools: null, durationMs: null },
        {
          role: "assistant",
          text: "",
          error: "This operation was aborted",
          thinking: "先读持仓。",
          tools: ["list_portfolio_positions"],
          durationMs: 9400,
        },
      ]);
      expect(visibleChatMessages(stampChatTurnDuration([
        { role: "user", content: "查持仓", timestamp: 10 },
        { role: "assistant", content: [{ type: "text", text: "先读取持仓。" }], timestamp: 11 },
        { role: "assistant", content: [{ type: "text", text: "已读取 11 只。" }], timestamp: 16 },
        { role: "assistant", content: [], errorMessage: "This operation was aborted", timestamp: 20 },
      ], 9400))).toEqual([
        { role: "user", text: "查持仓", error: null, thinking: null, tools: null, durationMs: null },
        {
          role: "assistant",
          text: "先读取持仓。\n\n已读取 11 只。",
          error: "This operation was aborted",
          thinking: null,
          tools: null,
          durationMs: 9400,
        },
      ]);
      expect(() => manager.delete(chat.id)).toThrow("等待");
      manager.release(chat.id); expect(manager.delete(chat.id)).toBe(true);
      expect(db.getChat(chat.id)).toBeUndefined(); expect(db.getChat(next.id)).toBeDefined();
      await expect(manager.acquire(chat.id)).rejects.toThrow("不存在");
    } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
  });
  it("reserves a session before async provider creation and recovers interrupted runs", async () => {
    const db = new InvestmentDatabase(":memory:"); const record = db.createChat();
    const factory = vi.fn(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); return { state: { messages: [] } } as unknown as Agent; });
    const manager = new PersistentChatSessions(db, factory);
    const first = manager.acquire(record.id);
    await expect(manager.acquire(record.id)).rejects.toMatchObject({ statusCode: 409 });
    await first; manager.release(record.id); await manager.acquire(record.id);
    expect(factory).toHaveBeenCalledTimes(1);
    db.saveChat(record.id, [{ role: "user", content: "未完成的问题" }], "running"); db.recoverInterruptedChats();
    expect(db.getChat(record.id)).toMatchObject({ status: "interrupted", title: "未完成的问题" });
    db.close();
  });
  it("drops the chosen user input and everything after it", () => {
    const transcript = [
      { role: "user", content: "第一问" },
      { role: "assistant", content: [{ type: "text", text: "第一答" }] },
      { role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "上下文" }] },
      { role: "user", content: "第二问" },
      { role: "assistant", content: "第二答" },
    ];
    expect(transcriptBeforeUserTurn(transcript, 1)).toEqual(transcript.slice(0, 3));
    expect(transcriptBeforeUserTurn(transcript, 0)).toEqual([]);
    expect(() => transcriptBeforeUserTurn(transcript, 2)).toThrow("要修改的输入不存在。");
  });
});
