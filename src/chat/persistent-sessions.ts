import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { InvestmentDatabase } from "../storage/database.js";
import { restoreChatCompaction } from "./compaction.js";
import { chartFromToolResult, type ChatOutputBlock } from "../tools/chart-tools.js";

export class ChatSessionError extends Error { constructor(message: string, readonly statusCode: number) { super(message); } }
interface LoadedSession { agent?: Agent; busy: boolean; lastUsedAt: number }
export class PersistentChatSessions {
  private readonly loaded = new Map<string, LoadedSession>();
  constructor(private readonly database: InvestmentDatabase, private readonly createAgent: () => Promise<Agent>) {}
  async acquire(id: string): Promise<Agent> {
    const stored = this.database.getChat(id);
    if (!stored) throw new ChatSessionError("会话不存在或已删除。", 404);
    let session = this.loaded.get(id);
    if (session?.busy) throw new ChatSessionError("当前会话仍在生成回答，请稍后再试。", 409);
    if (!session) { session = { busy: false, lastUsedAt: Date.now() }; this.loaded.set(id, session); }
    // Reserve before awaiting provider initialization, so concurrent requests cannot
    // create independent agents for the same conversation.
    session.busy = true;
    try {
      if (!session.agent) {
        const agent = await this.createAgent();
        agent.sessionId = id;
        agent.state.messages = stored.messages as AgentMessage[];
        restoreChatCompaction(agent, stored.compaction);
        session.agent = agent;
      }
      session.lastUsedAt = Date.now();
      return session.agent;
    } catch (error) { session.busy = false; throw error; }
  }
  release(id: string) { const session = this.loaded.get(id); if (session) { session.busy = false; session.lastUsedAt = Date.now(); } }
  isBusy(id: string): boolean { return this.loaded.get(id)?.busy ?? false; }
  delete(id: string): boolean {
    if (this.isBusy(id)) throw new ChatSessionError("请等待当前回答完成后再删除会话。", 409);
    const removed = this.database.deleteChat(id); this.loaded.delete(id); return removed;
  }
  dropIdleAgents(): void {
    for (const session of this.loaded.values()) if (!session.busy) delete session.agent;
  }
  cleanup() { for (const [id, session] of this.loaded) if (!session.busy && session.lastUsedAt < Date.now() - 12 * 60 * 60_000) this.loaded.delete(id); }
  async shutdown() {
    const agents = [...this.loaded.values()].flatMap((session) => session.agent ? [session.agent] : []);
    for (const agent of agents) agent.abort();
    await Promise.all(agents.map((agent) => agent.waitForIdle()));
  }
}

function chatMessageText(value: Record<string, unknown>): string {
  if (typeof value.content === "string") return value.content;
  if (!Array.isArray(value.content)) return "";
  return value.content.filter((part) => part?.type === "text").map((part) => part.text).join("");
}

function chatMessageProcess(content: unknown): { thinking: string; tools: string[] } {
  if (!Array.isArray(content)) return { thinking: "", tools: [] };
  let thinking = "";
  const tools: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as Record<string, unknown>;
    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) thinking += block.thinking;
    if (block.type === "toolCall" && typeof block.name === "string" && block.name) tools.push(block.name);
  }
  return { thinking, tools };
}

function chatTimestamp(value: Record<string, unknown>): number | null {
  return typeof value.timestamp === "number" && Number.isFinite(value.timestamp) ? value.timestamp : null;
}

function chatElapsedMs(value: Record<string, unknown>): number | null {
  return typeof value.elapsedMs === "number" && Number.isFinite(value.elapsedMs) && value.elapsedMs >= 0 ? value.elapsedMs : null;
}

export function stampChatTurnDuration(messages: unknown[], elapsedMs: number): unknown[] {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") continue;
    const value = message as Record<string, unknown>;
    if (value.role !== "assistant") continue;
    value.elapsedMs = elapsedMs;
    break;
  }
  return messages;
}

export function visibleChatMessages(messages: readonly unknown[]) {
  const visible: Array<{
    role: "user" | "assistant";
    text: string;
    error: string | null;
    thinking: string | null;
    tools: string[] | null;
    durationMs: number | null;
    blocks?: ChatOutputBlock[];
  }> = [];
  let pendingThinking = "";
  let pendingTools: string[] = [];
  let pendingBlocks: ChatOutputBlock[] = [];
  let pendingError: string | null = null;
  let turnOpen = false;
  let turnStartedAt: number | null = null;
  let turnEndedAt: number | null = null;
  let turnElapsedMs: number | null = null;
  const flushAssistant = () => {
    if (!turnOpen) return;
    if (!pendingBlocks.length && !pendingError && !pendingThinking && pendingTools.length === 0) {
      turnOpen = false;
      return;
    }
    visible.push({
      role: "assistant",
      text: pendingBlocks.flatMap((block) => block.type === "markdown" ? [block.text] : []).join("\n\n"),
      ...(pendingBlocks.some((block) => block.type === "chart") ? { blocks: pendingBlocks } : {}),
      error: pendingError,
      thinking: pendingThinking || null,
      tools: pendingTools.length > 0 ? pendingTools : null,
      durationMs: turnElapsedMs ?? (turnStartedAt != null && turnEndedAt != null && turnEndedAt >= turnStartedAt ? turnEndedAt - turnStartedAt : null),
    });
    pendingThinking = "";
    pendingTools = [];
    pendingBlocks = [];
    pendingError = null;
    turnOpen = false;
  };
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const value = message as Record<string, unknown>;
    const timestamp = chatTimestamp(value);
    if (value.role === "user") {
      flushAssistant();
      pendingThinking = "";
      pendingTools = [];
      pendingBlocks = [];
      pendingError = null;
      turnElapsedMs = null;
      const text = chatMessageText(value);
      if (!text && !value.errorMessage) continue;
      turnOpen = true;
      turnStartedAt = timestamp;
      turnEndedAt = timestamp;
      visible.push({
        role: "user",
        text,
        error: typeof value.errorMessage === "string" ? value.errorMessage : null,
        thinking: null,
        tools: null,
        durationMs: null,
      });
      continue;
    }
    if (!turnOpen) continue;
    if (timestamp != null) turnEndedAt = timestamp;
    const chart = chartFromToolResult(value);
    if (chart) pendingBlocks.push(chart);
    if (value.role !== "assistant") continue;
    const elapsedMs = chatElapsedMs(value);
    if (elapsedMs != null) turnElapsedMs = elapsedMs;
    const text = chatMessageText(value);
    const process = chatMessageProcess(value.content);
    if (process.thinking) pendingThinking += process.thinking;
    if (process.tools.length > 0) pendingTools.push(...process.tools);
    if (text) {
      const previous = pendingBlocks.at(-1);
      if (previous?.type === "markdown") previous.text += `\n\n${text}`;
      else pendingBlocks.push({ type: "markdown", text });
    }
    if (typeof value.errorMessage === "string" && value.errorMessage) pendingError = value.errorMessage;
  }
  flushAssistant();
  return visible;
}

export function transcriptBeforeUserTurn(messages: readonly unknown[], userIndex: number): unknown[] {
  if (!Number.isInteger(userIndex) || userIndex < 0) throw new ChatSessionError("要修改的输入不存在。", 400);
  let seen = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") continue;
    const value = message as Record<string, unknown>;
    if (value.role !== "user" || (!chatMessageText(value) && !value.errorMessage)) continue;
    if (seen === userIndex) return messages.slice(0, index);
    seen += 1;
  }
  throw new ChatSessionError("要修改的输入不存在。", 400);
}
