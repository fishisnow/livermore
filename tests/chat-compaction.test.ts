import { describe, expect, it } from "vitest";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { enableChatCompaction, noteChatTranscriptCut, projectChatContext, promptChat, restoreChatCompaction } from "../src/chat/compaction.js";
import { InvestmentDatabase } from "../src/storage/database.js";

const model = {
  id: "test",
  name: "test",
  provider: "test",
  api: "test",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  contextWindow: 100_000,
  maxTokens: 2048,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as Model<Api>;

function text(value: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text: value }], timestamp: Date.now() };
}

function assistant(value: string, usageTokens = 0): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: value }],
    api: "test",
    provider: "test",
    model: "test",
    timestamp: Date.now(),
    stopReason: "stop",
    usage: { input: usageTokens, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: usageTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function stream(message: AssistantMessage) {
  const events = createAssistantMessageEventStream();
  if (message.stopReason === "error") events.push({ type: "error", reason: "error", error: message });
  else {
    events.push({ type: "start", partial: message });
    events.push({ type: "done", reason: "stop", message });
  }
  events.end();
  return events;
}

function answer(value: string, stopReason: AssistantMessage["stopReason"] = "stop", errorMessage?: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: value }],
    api: "test",
    provider: "test",
    model: "test",
    timestamp: Date.now(),
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    usage: { input: 20, output: value.length, cacheRead: 0, cacheWrite: 0, totalTokens: 20 + value.length, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

describe("chat compaction", () => {
  it("summarizes older turns before the request and keeps the full transcript", async () => {
    const seen: string[] = [];
    const agent = new Agent({
      initialState: { model: { ...model, contextWindow: 3000 }, systemPrompt: "SYS_PROMPT", thinkingLevel: "off" },
      streamFn: (_model, context) => {
        const serialized = JSON.stringify(context);
        seen.push(serialized);
        const summarizing = serialized.includes("context summarization assistant");
        return stream(answer(summarizing ? "摘要：用户先研究了 EARLY_SECRET。" : "可以继续"));
      },
    });
    enableChatCompaction(agent);
    const early = "EARLY_SECRET ".padEnd(12_000, "甲");
    agent.state.messages = [
      ...agent.state.messages,
      text(early),
      assistant("早期结论".padEnd(12_000, "乙")),
      text("RECENT_MARKER"),
    ];
    await promptChat(agent, "继续问");
    const request = seen.find((item) => item.includes("SYS_PROMPT") && item.includes("<summary>"));
    expect(request).toBeTruthy();
    expect(request).toContain("SYS_PROMPT");
    expect(request).toContain("摘要：用户先研究了 EARLY_SECRET");
    expect(request).not.toContain("EARLY_SECRET ".padEnd(12_000, "甲"));
    expect(JSON.stringify(agent.state.messages)).toContain(early);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant" });
    expect(JSON.stringify(agent.state.messages.at(-1))).toContain("可以继续");
  });

  it("compacts and retries once after the provider rejects the prompt", async () => {
    let calls = 0;
    let modelRequest = "";
    const agent = new Agent({
      initialState: { model, systemPrompt: "SYS_PROMPT", thinkingLevel: "off" },
      streamFn: (_model, context) => {
        calls += 1;
        const serialized = JSON.stringify(context);
        if (serialized.includes("context summarization assistant")) return stream(answer("压缩后的研究摘要"));
        modelRequest = serialized;
        if (!serialized.includes("<summary>")) return stream(answer("", "error", "Requested token count exceeds the model's maximum context length of 1500 tokens"));
        return stream(answer("重试成功"));
      },
    });
    enableChatCompaction(agent);
    agent.state.messages = [
      ...agent.state.messages,
      text("EARLY_SECRET".padEnd(8_000, "甲")),
      assistant("早期".padEnd(8_000, "乙")),
      text("RECENT_MARKER"),
    ];
    await promptChat(agent, "新问题");
    expect(calls).toBeGreaterThan(1);
    expect(JSON.stringify(agent.state.messages.at(-1))).toContain("重试成功");
    expect(agent.state.errorMessage).toBeUndefined();
    expect(JSON.stringify(agent.state.messages)).toContain("EARLY_SECRET");
    expect(modelRequest).toContain("压缩后的研究摘要");
    expect(modelRequest).toContain("RECENT_MARKER");
    expect(modelRequest).not.toContain("EARLY_SECRET".padEnd(8_000, "甲"));
  });

  it("restores a checkpoint after restart and drops it when the kept turns are edited away", async () => {
    const database = new InvestmentDatabase(":memory:");
    const chat = database.createChat();
    const transcript = [text("第一问"), assistant("第一答"), text("第二问"), assistant("第二答")];
    database.saveChat(chat.id, transcript, "idle");
    database.setChatCompaction(chat.id, { summary: "开头已压缩", tokensBefore: 40, firstKeptIndex: 2, contextWindow: 8192 });
    const stored = database.getChat(chat.id);
    expect(stored?.compaction).toEqual({ summary: "开头已压缩", tokensBefore: 40, firstKeptIndex: 2, contextWindow: 8192 });
    const agent = new Agent({ initialState: { model, thinkingLevel: "off" }, streamFn: () => stream(answer("ok")) });
    enableChatCompaction(agent, { persist: (checkpoint) => database.setChatCompaction(chat.id, checkpoint) });
    agent.sessionId = chat.id;
    agent.state.messages = stored!.messages as AgentMessage[];
    restoreChatCompaction(agent, stored?.compaction);
    const projected = projectChatContext(agent.state.messages, stored?.compaction);
    expect(JSON.stringify(projected)).toContain("开头已压缩");
    expect(JSON.stringify(projected)).toContain("第二问");
    expect(JSON.stringify(projected)).not.toContain("第一问");
    agent.state.messages = agent.state.messages.slice(0, 2);
    noteChatTranscriptCut(agent);
    expect(database.getChat(chat.id)?.compaction).toBeUndefined();
    database.close();
  });
});
