import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BriefingTask, SourceItem } from "../briefings/types.js";
import { parseTavilyKeysFromEnv } from "../tavily/keys.js";
import { phoenixDataDirectory } from "../project-paths.js";
import { isMainlandSecurity } from "../market/normalized-market.js";
import { isCurrentOrPreviousTradingDay } from "../market/trading-day.js";
import { PoliticalRiskStore } from "../political-risk/store.js";
import { WatchStore } from "../watch/store.js";
import type { ChatChartBlock } from "../tools/chart-tools.js";

export type RunStatus = "running" | "succeeded" | "failed" | "skipped" | "interrupted";
export type BuiltinTaskName = BriefingTask | "portfolio-risk-check";
export type CustomTaskName = `custom-${string}`;
export type TaskName = BuiltinTaskName | CustomTaskName;
export interface CustomTask { id: CustomTaskName; title: string; createdAt: string; deletedAt: string | null }
export interface ChatRecord { id: string; title: string; createdAt: string; updatedAt: string; status: string; error: string | null }

/** Model-context checkpoint. The stored transcript keeps the turns this summary replaced. */
export interface ChatCompactionState {
  summary: string;
  tokensBefore: number;
  firstKeptIndex: number;
  contextWindow?: number;
}

export interface McpToolRecord {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
}

export interface McpServerRecord {
  id: string;
  name: string;
  endpoint: string;
  enabled: boolean;
  apiKey: string | null;
  apiKeysJson: string | null;
  authQueryParam: string | null;
  description: string;
  briefingSearch: boolean;
  tools: McpToolRecord[];
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerInsert {
  name: string;
  endpoint: string;
  enabled: boolean;
  apiKey: string | null;
  apiKeysJson?: string | null;
  authQueryParam: string | null;
  description: string;
  briefingSearch: boolean;
}

export interface NotificationDelivery {
  channel: string;
  status: string;
  errorMessage: string | null;
  attemptedAt: string;
}

export interface AlertRecord {
  id: string;
  runId: string | null;
  severity: "info" | "warning" | "critical";
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
  deliveries: NotificationDelivery[];
}

export interface StartRunInput {
  task: TaskName;
  mode: string;
  scheduledAt: string;
  idempotencyKey: string;
  force?: boolean;
}

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cost: number;
  costCurrency: string;
}

export interface RunRecord {
  id: string;
  task: string;
  mode: string;
  status: RunStatus;
  scheduledAt: string;
  startedAt: string;
  finishedAt: string | null;
  traceId: string | null;
  reportPath: string | null;
  sourceCount: number;
  warningCount: number;
  durationMs: number | null;
  errorMessage: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cost: number;
  costCurrency: string;
}

export interface RunEvaluation {
  evaluator: string;
  score: number;
  label: string;
  explanation: string;
}

export interface PortfolioPositionInput {
  symbol: string;
  quantity: number;
  purchasedAt: string;
  costBasis: number;
  /** 最新价上涨到该价时提醒；空表示不启用。 */
  alertAbove?: number | null;
  /** 最新价下跌到该价时提醒；空表示不启用。 */
  alertBelow?: number | null;
  /** 最近一次巡检按最新价 − N × ATR 写入；手动修改持仓时保留。 */
  atr?: number | null;
  atrStopLoss?: number | null;
}

export interface PortfolioPosition extends PortfolioPositionInput {
  id: string;
  alertAbove: number | null;
  alertBelow: number | null;
  alertAboveFiredAt: string | null;
  alertBelowFiredAt: string | null;
  /** 最近一次 ATR 止损报警时间。价格回到止损价上方后清空，下一次跌破才会再报。 */
  atrStopFiredAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestName: string | null;
  latestPrice: number | null;
  pnlPct: number | null;
  dayChangePct: number | null;
  /** 本交易日或上一交易日实际测得的 A 股主力净流入，单位元。更早的记录和港股不展示。 */
  mainNetInflow: number | null;
  atr: number | null;
  atrStopLoss: number | null;
  severity: "normal" | "warning" | "critical" | null;
  riskSummary: string | null;
  lastCheckedAt: string | null;
}

export interface PositionRiskCheckInput {
  runId: string;
  positionId: string;
  checkedAt: string;
  name?: string;
  currentPrice?: number;
  pnlPct?: number;
  dayChangePct?: number;
  mainNetInflow?: number;
  atr?: number;
  atrStopLoss?: number;
  severity: "normal" | "warning" | "critical";
  signals: string[];
  rawData: unknown;
}

export interface FeishuConversation {
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  subscribedReports: boolean;
  createdAt: string;
  lastMessageAt: string;
}

export class InvestmentDatabase {
  private readonly db: DatabaseSync;
  readonly watches: WatchStore;
  readonly politicalRisks: PoliticalRiskStore;

  constructor(filename: string) {
    if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
    this.watches = new WatchStore(this.db);
    this.politicalRisks = new PoliticalRiskStore(this.db, this.watches);
  }

  close(): void {
    this.db.close();
  }

  startRun(input: StartRunInput): string {
    this.reconcileInterruptedRuns();
    if (!input.force) {
      const existing = this.db.prepare(`
        SELECT id FROM task_runs
        WHERE idempotency_key = ? AND status IN ('running', 'succeeded')
        ORDER BY started_at DESC LIMIT 1
      `).get(input.idempotencyKey) as { id: string } | undefined;
      if (existing) throw new Error(`Task run already exists for this schedule: ${existing.id}`);
    }
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO task_runs (id, task, mode, status, scheduled_at, started_at, idempotency_key)
      VALUES (?, ?, ?, 'running', ?, ?, ?)
    `).run(id, input.task, input.mode, input.scheduledAt, new Date().toISOString(), input.idempotencyKey);
    return id;
  }

  setTraceId(runId: string, traceId: string): void {
    this.db.prepare("UPDATE task_runs SET trace_id = ? WHERE id = ?").run(traceId, runId);
  }

  succeedRun(input: {
    runId: string;
    reportPath: string;
    sourceCount: number;
    warningCount: number;
    usage: RunUsage;
  }): void {
    this.db.prepare(`
      UPDATE task_runs SET status = 'succeeded', finished_at = ?,
        duration_ms = CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER),
        report_path = ?, source_count = ?, warning_count = ?, input_tokens = ?, output_tokens = ?,
        cache_read_tokens = ?, cache_write_tokens = ?, reasoning_tokens = ?, cost = ?, cost_currency = ?
      WHERE id = ?
    `).run(
      new Date().toISOString(), new Date().toISOString(), input.reportPath, input.sourceCount,
      input.warningCount, input.usage.inputTokens, input.usage.outputTokens,
      input.usage.cacheReadTokens, input.usage.cacheWriteTokens, input.usage.reasoningTokens,
      input.usage.cost, input.usage.costCurrency, input.runId,
    );
  }

  failRun(runId: string, error: unknown): void {
    const finishedAt = new Date().toISOString();
    const message = error instanceof Error ? error.message : String(error);
    this.db.prepare(`
      UPDATE task_runs SET status = 'failed', finished_at = ?,
        duration_ms = CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER), error_message = ?
      WHERE id = ?
    `).run(finishedAt, finishedAt, message.slice(0, 4000), runId);
  }

  acquireTaskLock(task: TaskName, owner: string, ttlMs = 30 * 60_000): boolean {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM task_locks WHERE expires_at <= ?").run(now.toISOString());
      this.db.prepare("INSERT INTO task_locks (task, owner, expires_at) VALUES (?, ?, ?)").run(task, owner, expiresAt);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && error.message.includes("UNIQUE constraint")) return false;
      throw error;
    }
  }

  releaseTaskLock(task: TaskName, owner: string): void {
    this.db.prepare("DELETE FROM task_locks WHERE task = ? AND owner = ?").run(task, owner);
  }

  reconcileInterruptedRuns(now = new Date()): void {
    // Workers insert the run before taking the lock. Allow that handoff to finish.
    const startupCutoff = new Date(now.getTime() - 30_000).toISOString();
    this.db.prepare(`
      UPDATE task_runs
      SET status = 'interrupted', error_message = '本次运行中断，未记录完成结果。可重新运行任务。'
      WHERE status = 'running' AND started_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM task_locks
          WHERE task_locks.task = task_runs.task AND task_locks.owner = task_runs.id
            AND task_locks.expires_at > ?
        )
    `).run(startupCutoff, now.toISOString());
  }

  getActiveTaskRun(task: TaskName): RunRecord | undefined {
    const row = this.db.prepare(`
      SELECT r.* FROM task_locks l
      JOIN task_runs r ON r.id = l.owner AND r.task = l.task
      WHERE l.task = ? AND l.expires_at > ? AND r.status = 'running'
    `).get(task, new Date().toISOString());
    return row ? mapRunRecord(row) : undefined;
  }

  unseenSources(task: BriefingTask, localDate: string, sources: SourceItem[]): SourceItem[] {
    const statement = this.db.prepare("SELECT 1 FROM reported_sources WHERE task = ? AND local_date = ? AND source_id = ?");
    return sources.filter((source) => !statement.get(task, localDate, source.id));
  }

  commitSources(task: BriefingTask, localDate: string, sources: SourceItem[], runId: string): void {
    const insertSource = this.db.prepare(`
      INSERT INTO sources (id, url, title, published_at, retrieved_at, content_hash)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET url = excluded.url, title = excluded.title,
        published_at = excluded.published_at, retrieved_at = excluded.retrieved_at,
        content_hash = excluded.content_hash
    `);
    const link = this.db.prepare("INSERT OR IGNORE INTO run_sources (run_id, source_id, category) VALUES (?, ?, ?)");
    const report = this.db.prepare("INSERT OR IGNORE INTO reported_sources (task, local_date, source_id, run_id, reported_at) VALUES (?, ?, ?, ?, ?)");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const source of sources) {
        insertSource.run(
          source.id, source.url, source.title, source.publishedAt ?? null, source.retrievedAt,
          createHash("sha256").update(source.summary).digest("hex"),
        );
        link.run(runId, source.id, source.category);
        report.run(task, localDate, source.id, runId, new Date().toISOString());
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveReport(runId: string, reportPath: string, contentHash: string, charts: readonly ChatChartBlock[] = []): void {
    const id = randomUUID();
    const insert = this.db.prepare("INSERT INTO reports (id, run_id, path, content_hash, created_at) VALUES (?, ?, ?, ?, ?)");
    const now = new Date().toISOString();
    if (charts.length === 0) {
      insert.run(id, runId, reportPath, contentHash, now);
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      insert.run(id, runId, reportPath, contentHash, now);
      this.db.prepare("INSERT INTO report_charts (report_id, charts_json) VALUES (?, ?)").run(id, JSON.stringify(charts));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getReportCharts(runId: string, reportPath: string): ChatChartBlock[] {
    const row = this.db.prepare(`
      SELECT c.charts_json FROM reports r LEFT JOIN report_charts c ON c.report_id = r.id
      WHERE r.run_id = ? AND r.path = ? ORDER BY r.rowid DESC LIMIT 1
    `).get(runId, reportPath) as { charts_json: string | null } | undefined;
    return row?.charts_json ? JSON.parse(row.charts_json) as ChatChartBlock[] : [];
  }

  saveEvaluation(runId: string, evaluator: string, score: number, label: string, explanation: string): void {
    this.db.prepare(`
      INSERT INTO evaluations (id, run_id, evaluator, score, label, explanation, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), runId, evaluator, score, label, explanation, new Date().toISOString());
  }

  saveAlert(runId: string | null, severity: "info" | "warning" | "critical", title: string, body: string): string {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO alerts (id, run_id, severity, title, body, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'created', ?)
    `).run(id, runId, severity, title, body, new Date().toISOString());
    return id;
  }

  recordNotification(alertId: string, channel: string, status: "sent" | "failed", error?: string): void {
    this.db.prepare(`
      INSERT INTO notification_deliveries (id, alert_id, channel, status, error_message, attempted_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), alertId, channel, status, error ?? null, new Date().toISOString());
    if (status === "sent") this.db.prepare("UPDATE alerts SET status = 'sent' WHERE id = ?").run(alertId);
  }

  listAlerts(limit = 30): AlertRecord[] {
    return this.db.prepare("SELECT * FROM alerts ORDER BY created_at DESC, rowid DESC LIMIT ?").all(Math.max(1, Math.min(100, limit))).map((row) => this.mapAlert(row));
  }

  getAlert(id: string): AlertRecord | undefined {
    const row = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(id);
    return row ? this.mapAlert(row) : undefined;
  }

  acknowledgeAlert(id: string): boolean {
    return Number(this.db.prepare("UPDATE alerts SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE id = ?").run(new Date().toISOString(), id).changes) > 0;
  }

  unreadAlertCount(): number {
    return Number(this.db.prepare("SELECT count(*) AS count FROM alerts WHERE acknowledged_at IS NULL").get()!.count);
  }

  private mapAlert(row: unknown): AlertRecord {
    const value = row as Record<string, string | null>;
    return {
      id: value.id!, runId: value.run_id ?? null, severity: value.severity as AlertRecord["severity"],
      title: value.title!, body: value.body!, createdAt: value.created_at!, readAt: value.acknowledged_at ?? null,
      deliveries: this.db.prepare("SELECT * FROM notification_deliveries WHERE alert_id = ? ORDER BY attempted_at").all(value.id!).map((item) => ({
        channel: String(item.channel), status: String(item.status), errorMessage: item.error_message === null ? null : String(item.error_message), attemptedAt: String(item.attempted_at),
      })),
    };
  }

  getTaskConfiguration(task: TaskName): { value: unknown; revision: number; updatedAt: string } | undefined {
    const row = this.db.prepare("SELECT * FROM task_configurations WHERE task = ?").get(task);
    return row ? { value: JSON.parse(String(row.config_json)), revision: Number(row.revision), updatedAt: String(row.updated_at) } : undefined;
  }

  saveTaskConfiguration(task: TaskName, value: unknown, expectedRevision: number): boolean {
    const result = this.db.prepare(`
      INSERT INTO task_configurations (task, config_json, revision, updated_at) SELECT ?, ?, 1, ? WHERE ? = 0
      ON CONFLICT(task) DO UPDATE SET config_json = excluded.config_json, revision = task_configurations.revision + 1, updated_at = excluded.updated_at
      WHERE task_configurations.revision = ?
    `);
    const now = new Date().toISOString();
    // UPDATE separately: an INSERT ... WHERE false cannot reach ON CONFLICT.
    if (expectedRevision > 0) return Number(this.db.prepare("UPDATE task_configurations SET config_json = ?, revision = revision + 1, updated_at = ? WHERE task = ? AND revision = ?").run(JSON.stringify(value), now, task, expectedRevision).changes) === 1;
    return Number(result.run(task, JSON.stringify(value), now, expectedRevision, expectedRevision).changes) === 1;
  }

  claimScheduledTask(task: TaskName, slot: string): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO task_schedule_dispatches (task, slot, dispatched_at) VALUES (?, ?, ?)").run(task, slot, new Date().toISOString()).changes) === 1;
  }

  releaseScheduledTask(task: TaskName, slot: string): void {
    this.db.prepare("DELETE FROM task_schedule_dispatches WHERE task = ? AND slot = ?").run(task, slot);
  }

  researchHistory() {
    return this.db.prepare("SELECT payload FROM portfolio_research_signals ORDER BY day DESC").all()
      .map(row => JSON.parse(String(row.payload)) as import("../portfolio/research.js").Signal);
  }

  saveResearchSignals(signals: import("../portfolio/research.js").Signal[]) {
    const save = this.db.prepare(`INSERT INTO portfolio_research_signals(symbol,day,version,payload)
      VALUES(?,?,?,?) ON CONFLICT(symbol,day,version) DO UPDATE SET payload=excluded.payload
      WHERE json_extract(payload,'$.done')=0 AND json_extract(payload,'$.run')=json_extract(excluded.payload,'$.run')`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of signals) save.run(s.symbol, s.day, s.version, JSON.stringify(s));
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  listCustomTasks(): CustomTask[] {
    return this.db.prepare("SELECT * FROM custom_tasks WHERE deleted_at IS NULL ORDER BY created_at, id").all().map((row) => ({ id: String(row.id) as CustomTaskName, title: String(row.title), createdAt: String(row.created_at), deletedAt: null }));
  }

  getCustomTask(id: string): CustomTask | undefined { return this.listCustomTasks().find((item) => item.id === id); }

  createCustomTask(id: CustomTaskName, title: string, settings: unknown): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO custom_tasks (id, title, created_at) VALUES (?, ?, ?)").run(id, title, new Date().toISOString());
      if (!this.saveTaskConfiguration(id, settings, 0)) throw new Error("Task already exists.");
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  updateCustomTask(id: CustomTaskName, title: string, settings: unknown, revision: number): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.getCustomTask(id) || !this.saveTaskConfiguration(id, settings, revision)) { this.db.exec("ROLLBACK"); return false; }
      this.db.prepare("UPDATE custom_tasks SET title = ? WHERE id = ?").run(title, id);
      this.db.exec("COMMIT"); return true;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  deleteCustomTask(id: CustomTaskName): boolean {
    return Number(this.db.prepare("UPDATE custom_tasks SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").run(new Date().toISOString(), id).changes) > 0;
  }

  createChat(id = randomUUID()): ChatRecord {
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO chat_sessions (id, title, created_at, updated_at) VALUES (?, '新对话', ?, ?)").run(id, now, now);
    return this.getChat(id)!;
  }

  listChats(limit = 100, offset = 0): ChatRecord[] {
    return this.db.prepare("SELECT id, title, created_at, updated_at, status, error FROM chat_sessions ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?").all(Math.max(1, Math.min(100, limit)), Math.max(0, offset)).map(mapChat);
  }

  getChat(id: string): (ChatRecord & { messages: unknown[]; compaction?: ChatCompactionState }) | undefined {
    const row = this.db.prepare("SELECT * FROM chat_sessions WHERE id = ?").get(id) as { transcript_json?: unknown; compaction_json?: unknown } | undefined;
    if (!row) return undefined;
    const compaction = parseChatCompaction(row.compaction_json);
    return { ...mapChat(row), messages: JSON.parse(String(row.transcript_json)) as unknown[], ...(compaction ? { compaction } : {}) };
  }

  setChatCompaction(id: string, compaction: ChatCompactionState | undefined): void {
    this.db.prepare("UPDATE chat_sessions SET compaction_json = ? WHERE id = ?").run(compaction ? JSON.stringify(compaction) : null, id);
  }

  saveChat(id: string, messages: readonly unknown[], status: string, error: string | null = null): void {
    const first = messages.find((item) => !!item && typeof item === "object" && (item as { role?: unknown }).role === "user") as { content?: unknown } | undefined;
    const title = typeof first?.content === "string" ? first.content : Array.isArray(first?.content) ? first.content.filter((item) => item.type === "text").map((item) => item.text).join("") : "";
    this.db.prepare("UPDATE chat_sessions SET transcript_json = ?, title = CASE WHEN ? != '' THEN ? ELSE title END, status = ?, error = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(messages), title, title.replace(/\s+/g, " ").slice(0, 60), status, error, new Date().toISOString(), id);
  }

  deleteChat(id: string): boolean { return Number(this.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(id).changes) > 0; }

  recoverInterruptedChats(): void { this.db.prepare("UPDATE chat_sessions SET status = 'interrupted', error = '上次回答因服务退出而中断，可继续提问。' WHERE status = 'running'").run(); }

  upsertFeishuConversation(input: {
    chatId: string;
    chatType: "p2p" | "group";
    senderId: string;
    seenAt: string;
  }): FeishuConversation {
    this.db.prepare(`
      INSERT INTO feishu_conversations (
        chat_id, chat_type, sender_id, subscribed_reports, created_at, last_message_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        chat_type = excluded.chat_type,
        sender_id = excluded.sender_id,
        last_message_at = excluded.last_message_at
    `).run(
      input.chatId,
      input.chatType,
      input.senderId,
      input.chatType === "p2p" ? 1 : 0,
      input.seenAt,
      input.seenAt,
    );
    return this.getFeishuConversation(input.chatId)!;
  }

  getFeishuConversation(chatId: string): FeishuConversation | undefined {
    const row = this.db.prepare("SELECT * FROM feishu_conversations WHERE chat_id = ?").get(chatId);
    return row ? mapFeishuConversation(row) : undefined;
  }

  setFeishuReportSubscription(chatId: string, subscribed: boolean): boolean {
    const result = this.db.prepare(`
      UPDATE feishu_conversations SET subscribed_reports = ? WHERE chat_id = ?
    `).run(subscribed ? 1 : 0, chatId);
    return Number(result.changes) > 0;
  }

  listFeishuReportRecipients(): FeishuConversation[] {
    return (this.db.prepare(`
      SELECT * FROM feishu_conversations
      WHERE subscribed_reports = 1
      ORDER BY created_at
    `).all() as unknown[]).map(mapFeishuConversation);
  }

  claimFeishuMessage(input: {
    messageId: string;
    chatId: string;
    receivedAt: string;
  }): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO feishu_messages (message_id, chat_id, received_at)
      VALUES (?, ?, ?)
    `).run(input.messageId, input.chatId, input.receivedAt);
    return Number(result.changes) > 0;
  }

  createPosition(input: PortfolioPositionInput): PortfolioPosition {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO portfolio_positions (
        id, symbol, quantity, purchased_at, cost_basis, alert_above, alert_below,
        atr, atr_stop_loss, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, normalizeSymbol(input.symbol), input.quantity, input.purchasedAt, input.costBasis,
      input.alertAbove ?? null, input.alertBelow ?? null,
      input.atr ?? null, input.atrStopLoss ?? null, now, now,
    );
    return this.getPosition(id)!;
  }

  updatePosition(id: string, input: PortfolioPositionInput): PortfolioPosition | undefined {
    const current = this.getPosition(id);
    if (!current) return undefined;
    const alertAbove = input.alertAbove ?? null;
    const alertBelow = input.alertBelow ?? null;
    this.db.prepare(`
      UPDATE portfolio_positions
      SET symbol = ?, quantity = ?, purchased_at = ?, cost_basis = ?,
          alert_above = ?, alert_below = ?,
          alert_above_fired_at = ?, alert_below_fired_at = ?,
          atr_stop_fired_at = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      normalizeSymbol(input.symbol), input.quantity, input.purchasedAt, input.costBasis,
      alertAbove, alertBelow,
      sameNumber(current.alertAbove, alertAbove) ? current.alertAboveFiredAt : null,
      sameNumber(current.alertBelow, alertBelow) ? current.alertBelowFiredAt : null,
      current.symbol === normalizeSymbol(input.symbol) ? current.atrStopFiredAt : null,
      new Date().toISOString(), id,
    );
    return this.getPosition(id);
  }

  updatePositionAtrStop(id: string, atr: number, atrStopLoss: number): void {
    this.db.prepare(`
      UPDATE portfolio_positions SET atr = ?, atr_stop_loss = ?, updated_at = ? WHERE id = ?
    `).run(atr, atrStopLoss, new Date().toISOString(), id);
  }

  getAtrStopMultiplier(): number {
    const row = this.db.prepare("SELECT value FROM app_meta WHERE key = ?").get(ATR_STOP_MULTIPLIER_KEY) as { value: string } | undefined;
    const value = row ? Number(row.value) : 2;
    return Number.isFinite(value) && value > 0 && value <= 20 ? value : 2;
  }

  setAtrStopMultiplier(value: number): number {
    if (!Number.isFinite(value) || value <= 0 || value > 20) throw new Error("ATR 倍数必须是大于 0 且不超过 20 的数字。");
    this.db.prepare(`
      INSERT INTO app_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(ATR_STOP_MULTIPLIER_KEY, String(value));
    return value;
  }

  setPriceAlertFired(id: string, side: "above" | "below", firedAt: string | null): void {
    const column = side === "above" ? "alert_above_fired_at" : "alert_below_fired_at";
    this.db.prepare(`UPDATE portfolio_positions SET ${column} = ? WHERE id = ?`).run(firedAt, id);
  }

  setAtrStopAlertFired(id: string, firedAt: string | null): void {
    this.db.prepare("UPDATE portfolio_positions SET atr_stop_fired_at = ? WHERE id = ?").run(firedAt, id);
  }

  /** 富途实时报价写入持仓；列表优先展示这些字段。 */
  updatePositionLiveQuote(id: string, currentPrice: number, dayChangePct: number | null): void {
    this.db.prepare(`
      UPDATE portfolio_positions
      SET live_price = ?, live_day_change_pct = ?, live_quoted_at = ?
      WHERE id = ?
    `).run(currentPrice, dayChangePct, new Date().toISOString(), id);
  }

  deletePosition(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM portfolio_positions WHERE id = ?").run(id).changes) > 0;
  }

  listPositions(now = new Date()): PortfolioPosition[] {
    return this.db.prepare(`${POSITION_SNAPSHOT_SQL}
      ORDER BY p.created_at, p.symbol
    `).all().map((row) => mapPortfolioPosition(row, now));
  }

  getPosition(id: string, now = new Date()): PortfolioPosition | undefined {
    const row = this.db.prepare(`${POSITION_SNAPSHOT_SQL}
      WHERE p.id = ?
    `).get(id);
    return row ? mapPortfolioPosition(row, now) : undefined;
  }

  previousPricedRisk(positionId: string, before: string) {
    return this.db.prepare(`
      SELECT checked_at AS checkedAt, severity, current_price AS price,
             CASE WHEN json_valid(raw_data_json) THEN
               substr(json_extract(raw_data_json, '$.evidence[0].row.asOf'), 1, 10)
             END AS quoteDay,
             pnl_pct AS pnlPct, day_change_pct AS dayChangePct,
             main_net_inflow / 10000.0 AS mainNetInflowWan, risk_summary AS reason
      FROM position_risk_checks
      WHERE position_id = ? AND checked_at < ? AND current_price > 0
      ORDER BY checked_at DESC LIMIT 1
    `).get(positionId, before) ?? null;
  }

  savePositionRiskCheck(input: PositionRiskCheckInput): {
    id: string;
    previousSeverity: "normal" | "warning" | "critical" | null;
    lastAlertedAt: string | null;
  } {
    const previous = this.db.prepare(`
      SELECT severity, alerted_at FROM position_risk_checks
      WHERE position_id = ? ORDER BY checked_at DESC LIMIT 1
    `).get(input.positionId) as { severity: "normal" | "warning" | "critical"; alerted_at: string | null } | undefined;
    const lastAlert = this.db.prepare(`
      SELECT alerted_at FROM position_risk_checks
      WHERE position_id = ? AND alerted_at IS NOT NULL ORDER BY alerted_at DESC LIMIT 1
    `).get(input.positionId) as { alerted_at: string } | undefined;
    const id = randomUUID();
    const mainNetInflow = input.mainNetInflow ?? null;
    this.db.prepare(`
      INSERT INTO position_risk_checks (
        id, run_id, position_id, checked_at, name, current_price, pnl_pct, day_change_pct,
        main_net_inflow, atr, atr_stop_loss, severity, risk_summary, signals_json, raw_data_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.runId, input.positionId, input.checkedAt, input.name ?? null,
      input.currentPrice ?? null, input.pnlPct ?? null, input.dayChangePct ?? null,
      mainNetInflow, input.atr ?? null, input.atrStopLoss ?? null,
      input.severity, input.signals.join("；"),
      JSON.stringify(input.signals), JSON.stringify(input.rawData).slice(0, 100_000),
    );
    return {
      id,
      previousSeverity: previous?.severity ?? null,
      lastAlertedAt: lastAlert?.alerted_at ?? null,
    };
  }

  markPositionRiskAlerted(ids: string[], alertedAt = new Date().toISOString()): void {
    const statement = this.db.prepare("UPDATE position_risk_checks SET alerted_at = ? WHERE id = ?");
    for (const id of ids) statement.run(alertedAt, id);
  }

  listRuns(limit = 20, task?: TaskName): RunRecord[] {
    const rows = task
      ? this.db.prepare("SELECT * FROM task_runs WHERE task = ? ORDER BY started_at DESC LIMIT ?").all(task, limit)
      : this.db.prepare("SELECT * FROM task_runs ORDER BY started_at DESC LIMIT ?").all(limit);
    return rows.map(mapRunRecord);
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM task_runs WHERE id = ?").get(id);
    return row ? mapRunRecord(row) : undefined;
  }

  getRunEvaluations(id: string): RunEvaluation[] {
    return this.db.prepare(`
      SELECT evaluator, score, label, explanation
      FROM evaluations WHERE run_id = ? ORDER BY created_at
    `).all(id).map((row) => {
      const value = row as Record<string, string | number>;
      return {
        evaluator: String(value.evaluator),
        score: Number(value.score),
        label: String(value.label),
        explanation: String(value.explanation),
      };
    });
  }

  listMcpServers(): McpServerRecord[] {
    return this.db.prepare("SELECT * FROM mcp_servers ORDER BY created_at, name").all().map(mapMcpServer);
  }

  getMcpServer(id: string): McpServerRecord | undefined {
    const row = this.db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id);
    return row ? mapMcpServer(row) : undefined;
  }

  insertMcpServer(input: McpServerInsert): McpServerRecord {
    const now = new Date().toISOString();
    const id = randomUUID();
    if (input.briefingSearch) this.db.prepare("UPDATE mcp_servers SET briefing_search = 0").run();
    this.db.prepare(`
      INSERT INTO mcp_servers (
        id, name, endpoint, enabled, api_key, api_keys_json, auth_query_param, description, briefing_search, tools_json, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?, ?)
    `).run(
      id, input.name, input.endpoint, input.enabled ? 1 : 0, input.apiKey, input.apiKeysJson ?? null,
      input.authQueryParam, input.description, input.briefingSearch ? 1 : 0, now, now,
    );
    return this.getMcpServer(id)!;
  }

  updateMcpServer(id: string, patch: Partial<McpServerInsert & { tools: McpToolRecord[]; lastError: string | null }>): McpServerRecord | undefined {
    const current = this.getMcpServer(id);
    if (!current) return undefined;
    const next = {
      name: patch.name ?? current.name,
      endpoint: patch.endpoint ?? current.endpoint,
      enabled: patch.enabled ?? current.enabled,
      apiKey: patch.apiKey === undefined ? current.apiKey : patch.apiKey,
      apiKeysJson: patch.apiKeysJson === undefined ? current.apiKeysJson : patch.apiKeysJson,
      authQueryParam: patch.authQueryParam === undefined ? current.authQueryParam : patch.authQueryParam,
      description: patch.description ?? current.description,
      briefingSearch: patch.briefingSearch ?? current.briefingSearch,
      tools: patch.tools ?? current.tools,
      lastError: patch.lastError === undefined ? current.lastError : patch.lastError,
    };
    const now = new Date().toISOString();
    if (next.briefingSearch) this.db.prepare("UPDATE mcp_servers SET briefing_search = 0 WHERE id != ?").run(id);
    this.db.prepare(`
      UPDATE mcp_servers
      SET name = ?, endpoint = ?, enabled = ?, api_key = ?, api_keys_json = ?, auth_query_param = ?, description = ?,
          briefing_search = ?, tools_json = ?, last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.name, next.endpoint, next.enabled ? 1 : 0, next.apiKey, next.apiKeysJson, next.authQueryParam, next.description,
      next.briefingSearch ? 1 : 0, JSON.stringify(next.tools), next.lastError, now, id,
    );
    return this.getMcpServer(id);
  }

  deleteMcpServer(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id).changes) > 0;
  }

  getTavilyPoolCursor(): number {
    const row = this.db.prepare("SELECT value FROM app_meta WHERE key = 'tavily.pool.cursor'").get() as { value?: string } | undefined;
    const parsed = Number.parseInt(row?.value ?? "0", 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  setTavilyPoolCursor(value: number): void {
    const cursor = Number.isInteger(value) && value >= 0 ? value : 0;
    this.db.prepare(`
      INSERT INTO app_meta (key, value) VALUES ('tavily.pool.cursor', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(String(cursor));
  }

  isTavilyKeyExhausted(fingerprint: string, month: string): boolean {
    const row = this.db.prepare(`
      SELECT exhausted FROM tavily_key_state WHERE fingerprint = ? AND month = ?
    `).get(fingerprint, month) as { exhausted?: number } | undefined;
    return Number(row?.exhausted) === 1;
  }

  clearTavilyKeyExhausted(fingerprint: string, month: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO tavily_key_state (fingerprint, month, use_count, exhausted, updated_at)
      VALUES (?, ?, 0, 0, ?)
      ON CONFLICT(fingerprint, month) DO UPDATE SET
        exhausted = 0, updated_at = excluded.updated_at
    `).run(fingerprint, month, now);
  }

  markTavilyKeyExhausted(fingerprint: string, month: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO tavily_key_state (fingerprint, month, use_count, exhausted, updated_at)
      VALUES (?, ?, 0, 1, ?)
      ON CONFLICT(fingerprint, month) DO UPDATE SET
        exhausted = 1, updated_at = excluded.updated_at
    `).run(fingerprint, month, now);
  }

  incrementTavilyKeyUse(fingerprint: string, month: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO tavily_key_state (fingerprint, month, use_count, exhausted, updated_at)
      VALUES (?, ?, 1, 0, ?)
      ON CONFLICT(fingerprint, month) DO UPDATE SET
        use_count = tavily_key_state.use_count + 1, updated_at = excluded.updated_at
    `).run(fingerprint, month, now);
  }

  private seedMcpRegistry(): void {
    const seeded = this.db.prepare("SELECT value FROM app_meta WHERE key = 'mcp_registry_seeded'").get();
    if (seeded) return;
    const enabled = (process.env.TAVILY_MCP_ENABLED ?? "").trim().toLowerCase() !== "false";
    const endpoint = process.env.TAVILY_MCP_URL?.trim() || "https://mcp.tavily.com/mcp/";
    const keys = parseTavilyKeysFromEnv(process.env);
    const apiKeysJson = keys.length > 0 ? JSON.stringify(keys) : null;
    const apiKey = keys[0] ?? null;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO mcp_servers (
        id, name, endpoint, enabled, api_key, api_keys_json, auth_query_param, description, briefing_search, tools_json, last_error, created_at, updated_at
      ) VALUES ('tavily', 'Tavily Search', ?, ?, ?, ?, 'tavilyApiKey', '', 1, '[]', NULL, ?, ?)
    `).run(endpoint, enabled ? 1 : 0, apiKey, apiKeysJson, now, now);
    this.db.prepare("INSERT INTO app_meta (key, value) VALUES ('mcp_registry_seeded', '1')").run();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY, task TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
        scheduled_at TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, idempotency_key TEXT NOT NULL,
        trace_id TEXT, report_path TEXT, source_count INTEGER NOT NULL DEFAULT 0,
        warning_count INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, error_message TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
        cost_currency TEXT NOT NULL DEFAULT 'USD'
      );
      CREATE INDEX IF NOT EXISTS idx_task_runs_task_started ON task_runs(task, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_task_runs_key_status ON task_runs(idempotency_key, status);
      CREATE INDEX IF NOT EXISTS idx_task_runs_running_started ON task_runs(started_at) WHERE status = 'running';
      CREATE TABLE IF NOT EXISTS task_configurations (
        task TEXT PRIMARY KEY, config_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS custom_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        transcript_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'idle', error TEXT,
        compaction_json TEXT
      );
      CREATE TABLE IF NOT EXISTS task_schedule_dispatches (
        task TEXT NOT NULL, slot TEXT NOT NULL, dispatched_at TEXT NOT NULL, PRIMARY KEY(task, slot)
      );
      CREATE TABLE IF NOT EXISTS task_locks (task TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL, published_at TEXT,
        retrieved_at TEXT NOT NULL, content_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_sources (
        run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES sources(id), category TEXT NOT NULL,
        PRIMARY KEY(run_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS reported_sources (
        task TEXT NOT NULL, local_date TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES sources(id),
        run_id TEXT NOT NULL REFERENCES task_runs(id), reported_at TEXT NOT NULL,
        PRIMARY KEY(task, local_date, source_id)
      );
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES task_runs(id), path TEXT NOT NULL,
        content_hash TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_charts (
        report_id TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE, charts_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS evaluations (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES task_runs(id), evaluator TEXT NOT NULL,
        score REAL NOT NULL, label TEXT NOT NULL, explanation TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY, run_id TEXT REFERENCES task_runs(id), severity TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
        acknowledged_at TEXT
      );
      CREATE TABLE IF NOT EXISTS notification_deliveries (
        id TEXT PRIMARY KEY, alert_id TEXT NOT NULL REFERENCES alerts(id), channel TEXT NOT NULL,
        status TEXT NOT NULL, error_message TEXT, attempted_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feishu_conversations (
        chat_id TEXT PRIMARY KEY, chat_type TEXT NOT NULL, sender_id TEXT NOT NULL,
        subscribed_reports INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, last_message_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feishu_messages (
        message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feishu_conversations_subscribed
        ON feishu_conversations(subscribed_reports, created_at);
      CREATE TABLE IF NOT EXISTS portfolio_positions (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity > 0),
        purchased_at TEXT NOT NULL, cost_basis REAL NOT NULL CHECK(cost_basis > 0),
        alert_above REAL, alert_below REAL, alert_above_fired_at TEXT, alert_below_fired_at TEXT,
        atr REAL, atr_stop_loss REAL, atr_stop_fired_at TEXT,
        live_price REAL, live_day_change_pct REAL, live_quoted_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_portfolio_positions_symbol ON portfolio_positions(symbol);
      CREATE TABLE IF NOT EXISTS position_risk_checks (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
        position_id TEXT NOT NULL REFERENCES portfolio_positions(id) ON DELETE CASCADE,
        checked_at TEXT NOT NULL, name TEXT, current_price REAL, pnl_pct REAL, day_change_pct REAL,
        main_net_inflow REAL, atr REAL, atr_stop_loss REAL, severity TEXT NOT NULL, risk_summary TEXT NOT NULL,
        signals_json TEXT NOT NULL, raw_data_json TEXT NOT NULL, alerted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_position_risk_latest
        ON position_risk_checks(position_id, checked_at DESC);
      CREATE TABLE IF NOT EXISTS portfolio_research_signals (
        symbol TEXT NOT NULL, day TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(symbol,day,version));
      CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL, enabled INTEGER NOT NULL,
        api_key TEXT, auth_query_param TEXT, description TEXT NOT NULL DEFAULT '',
        briefing_search INTEGER NOT NULL DEFAULT 0, tools_json TEXT NOT NULL DEFAULT '[]',
        last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watches (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'local', title TEXT NOT NULL, question TEXT NOT NULL,
        scope_json TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, rationale TEXT NOT NULL DEFAULT '',
        current_state_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        tracking_started_at TEXT, last_checked_at TEXT, ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_watches_status ON watches(status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS watch_runs (
        id TEXT PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL,
        query_scope_json TEXT NOT NULL, coverage_json TEXT NOT NULL, summary TEXT, error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_watch_runs_watch ON watch_runs(watch_id, started_at DESC);
      CREATE TABLE IF NOT EXISTS watch_signals (
        id TEXT PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES watch_runs(id) ON DELETE CASCADE,
        type TEXT NOT NULL, direction TEXT NOT NULL, importance TEXT NOT NULL,
        summary TEXT NOT NULL, previous_state TEXT NOT NULL, new_evidence TEXT NOT NULL,
        impact TEXT NOT NULL, confidence TEXT NOT NULL, sources_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL, detected_at TEXT NOT NULL, UNIQUE(watch_id, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS idx_watch_signals_watch ON watch_signals(watch_id, detected_at DESC);
    `);
    const runColumns = this.db.prepare("PRAGMA table_info(task_runs)").all() as Array<{ name: string }>;
    if (!runColumns.some((column) => column.name === "cost_currency")) {
      this.db.exec("ALTER TABLE task_runs ADD COLUMN cost_currency TEXT NOT NULL DEFAULT 'USD'");
    }
    this.ensureColumn("portfolio_positions", "alert_above", "REAL");
    this.ensureColumn("portfolio_positions", "alert_below", "REAL");
    this.ensureColumn("portfolio_positions", "alert_above_fired_at", "TEXT");
    this.ensureColumn("portfolio_positions", "alert_below_fired_at", "TEXT");
    this.ensureColumn("portfolio_positions", "atr", "REAL");
    this.ensureColumn("portfolio_positions", "atr_stop_loss", "REAL");
    this.ensureColumn("portfolio_positions", "atr_stop_fired_at", "TEXT");
    this.ensureColumn("portfolio_positions", "live_price", "REAL");
    this.ensureColumn("portfolio_positions", "live_day_change_pct", "REAL");
    this.ensureColumn("portfolio_positions", "live_quoted_at", "TEXT");
    this.ensureColumn("position_risk_checks", "atr", "REAL");
    this.ensureColumn("position_risk_checks", "atr_stop_loss", "REAL");
    this.ensureColumnOn("mcp_servers", "api_keys_json", "TEXT");
    this.ensureColumnOn("chat_sessions", "compaction_json", "TEXT");
    this.ensureColumnOn("watch_runs", "trace_id", "TEXT");
    this.backfillWatchRunTraces();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tavily_key_state (
        fingerprint TEXT NOT NULL,
        month TEXT NOT NULL,
        use_count INTEGER NOT NULL DEFAULT 0,
        exhausted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (fingerprint, month)
      );
    `);
    this.seedMcpRegistry();
  }

  /** 已有检查的 trace 写在 Phoenix 里，补到 watch_runs，方便雷达记录直接打开。 */
  private backfillWatchRunTraces(): void {
    if (this.db.prepare("SELECT value FROM app_meta WHERE key = 'watch_traces_backfilled'").get()) return;
    const pending = this.db.prepare("SELECT COUNT(*) AS count FROM watch_runs WHERE trace_id IS NULL").get() as { count?: number } | undefined;
    if (!Number(pending?.count ?? 0)) {
      this.db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('watch_traces_backfilled', '1')").run();
      return;
    }
    const file = path.join(phoenixDataDirectory, "phoenix.db");
    if (!existsSync(file)) return;
    let phoenix: DatabaseSync | null = null;
    try {
      phoenix = new DatabaseSync(file, { readOnly: true });
      const rows = phoenix.prepare(`
        SELECT t.trace_id AS trace_id, json_extract(s.attributes, '$.livermore.watch.run.id') AS run_id
        FROM spans s
        JOIN traces t ON t.id = s.trace_rowid
        WHERE s.name = 'watch.check'
          AND json_extract(s.attributes, '$.livermore.watch.run.id') IS NOT NULL
      `).all() as Array<{ trace_id?: string; run_id?: string }>;
      const update = this.db.prepare("UPDATE watch_runs SET trace_id = ? WHERE id = ? AND trace_id IS NULL");
      for (const row of rows) {
        const traceId = String(row.trace_id ?? "");
        const runId = String(row.run_id ?? "");
        if (!/^[0-9a-f]{32}$/.test(traceId) || !runId) continue;
        update.run(traceId, runId);
      }
      this.db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('watch_traces_backfilled', '1')").run();
    } catch (error) {
      console.warn(`雷达检查 Trace 补齐失败：${error instanceof Error ? error.message : error}`);
    } finally {
      phoenix?.close();
    }
  }

  private ensureColumnOn(table: string, name: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }

  private ensureColumn(table: "portfolio_positions" | "position_risk_checks", name: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
}

const ATR_STOP_MULTIPLIER_KEY = "portfolio.atr_stop_multiplier";

function mapMcpServer(row: unknown): McpServerRecord {
  const value = row as Record<string, string | number | null>;
  let tools: McpToolRecord[] = [];
  try {
    const parsed = JSON.parse(String(value.tools_json ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      tools = parsed.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const tool = item as Record<string, unknown>;
        if (typeof tool.name !== "string" || typeof tool.enabled !== "boolean") return [];
        return [{
          name: tool.name,
          description: typeof tool.description === "string" ? tool.description : "",
          inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema as Record<string, unknown> : { type: "object", properties: {} },
          enabled: tool.enabled,
        }];
      });
    }
  } catch {
    tools = [];
  }
  return {
    id: String(value.id),
    name: String(value.name),
    endpoint: String(value.endpoint),
    enabled: Number(value.enabled) === 1,
    apiKey: value.api_key == null ? null : String(value.api_key),
    apiKeysJson: value.api_keys_json == null ? null : String(value.api_keys_json),
    authQueryParam: value.auth_query_param == null ? null : String(value.auth_query_param),
    description: String(value.description ?? ""),
    briefingSearch: Number(value.briefing_search) === 1,
    tools,
    lastError: value.last_error == null ? null : String(value.last_error),
    createdAt: String(value.created_at),
    updatedAt: String(value.updated_at),
  };
}

function parseChatCompaction(value: unknown): ChatCompactionState | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const parsed = JSON.parse(value) as Partial<ChatCompactionState>;
    if (typeof parsed.summary !== "string" || parsed.summary.trim().length === 0) return undefined;
    if (typeof parsed.firstKeptIndex !== "number" || !Number.isInteger(parsed.firstKeptIndex) || parsed.firstKeptIndex < 1) return undefined;
    if (typeof parsed.tokensBefore !== "number" || !Number.isFinite(parsed.tokensBefore)) return undefined;
    const contextWindow = typeof parsed.contextWindow === "number" && Number.isFinite(parsed.contextWindow) && parsed.contextWindow > 0 ? parsed.contextWindow : undefined;
    return {
      summary: parsed.summary,
      tokensBefore: parsed.tokensBefore,
      firstKeptIndex: parsed.firstKeptIndex,
      ...(contextWindow ? { contextWindow } : {}),
    };
  } catch {
    return undefined;
  }
}

function mapChat(row: unknown): ChatRecord {
  const item = row as Record<string, unknown>;
  return { id: String(item.id), title: String(item.title), createdAt: String(item.created_at), updatedAt: String(item.updated_at), status: String(item.status), error: item.error == null ? null : String(item.error) };
}

const POSITION_SNAPSHOT_SQL = `
  SELECT p.*,
    c.name AS latest_name,
    CASE WHEN p.live_price IS NOT NULL THEN p.live_price ELSE c.current_price END AS latest_price,
    CASE
      WHEN p.live_price IS NOT NULL AND p.cost_basis > 0
        THEN ROUND(((p.live_price - p.cost_basis) / p.cost_basis) * 100, 4)
      ELSE c.pnl_pct
    END AS pnl_pct,
    CASE WHEN p.live_day_change_pct IS NOT NULL THEN p.live_day_change_pct ELSE c.day_change_pct END AS day_change_pct,
    flow.main_net_inflow AS measured_main_net_inflow,
    flow.checked_at AS measured_main_net_inflow_at,
    c.severity, c.risk_summary, c.checked_at AS last_checked_at
  FROM portfolio_positions p
  LEFT JOIN position_risk_checks c ON c.id = (
    SELECT latest.id FROM position_risk_checks latest
    WHERE latest.position_id = p.id ORDER BY latest.checked_at DESC LIMIT 1
  )
  LEFT JOIN position_risk_checks flow ON flow.id = (
    SELECT measured.id FROM position_risk_checks measured
    WHERE measured.position_id = p.id
      AND measured.main_net_inflow IS NOT NULL
      AND instr(measured.raw_data_json, '"mainNetInflow"') > 0
    ORDER BY measured.checked_at DESC LIMIT 1
  )
`;

function displayedMainNetInflow(value: Record<string, string | number | null>, now: Date): number | null {
  if (!isMainlandSecurity(String(value.symbol ?? ""))) return null;
  const measuredAt = value.measured_main_net_inflow_at;
  if (measuredAt == null || !isCurrentOrPreviousTradingDay(String(measuredAt), now)) return null;
  return nullableNumber(value.measured_main_net_inflow);
}

function mapPortfolioPosition(row: unknown, now: Date): PortfolioPosition {
  const value = row as Record<string, string | number | null>;
  return {
    id: String(value.id),
    symbol: String(value.symbol),
    quantity: Number(value.quantity),
    purchasedAt: String(value.purchased_at),
    costBasis: Number(value.cost_basis),
    alertAbove: nullableNumber(value.alert_above),
    alertBelow: nullableNumber(value.alert_below),
    alertAboveFiredAt: value.alert_above_fired_at === null || value.alert_above_fired_at === undefined ? null : String(value.alert_above_fired_at),
    alertBelowFiredAt: value.alert_below_fired_at === null || value.alert_below_fired_at === undefined ? null : String(value.alert_below_fired_at),
    atrStopFiredAt: value.atr_stop_fired_at == null ? null : String(value.atr_stop_fired_at),
    createdAt: String(value.created_at),
    updatedAt: String(value.updated_at),
    latestName: value.latest_name === null ? null : String(value.latest_name),
    latestPrice: nullableNumber(value.latest_price),
    pnlPct: nullableNumber(value.pnl_pct),
    dayChangePct: nullableNumber(value.day_change_pct),
    mainNetInflow: displayedMainNetInflow(value, now),
    atr: nullableNumber(value.atr),
    atrStopLoss: nullableNumber(value.atr_stop_loss),
    severity: value.severity === null ? null : value.severity as PortfolioPosition["severity"],
    riskSummary: value.risk_summary === null ? null : String(value.risk_summary),
    lastCheckedAt: value.last_checked_at === null ? null : String(value.last_checked_at),
  };
}

function mapFeishuConversation(row: unknown): FeishuConversation {
  const value = row as Record<string, string | number>;
  return {
    chatId: String(value.chat_id),
    chatType: String(value.chat_type) as FeishuConversation["chatType"],
    senderId: String(value.sender_id),
    subscribedReports: Number(value.subscribed_reports) === 1,
    createdAt: String(value.created_at),
    lastMessageAt: String(value.last_message_at),
  };
}

function nullableNumber(value: string | number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function normalizeSymbol(value: string): string {
  return value.trim().toUpperCase();
}

function sameNumber(left: number | null, right: number | null): boolean {
  return left === right;
}

function mapRunRecord(row: unknown): RunRecord {
  const value = row as Record<string, string | number | null>;
  return {
    id: String(value.id), task: String(value.task), mode: String(value.mode), status: String(value.status) as RunStatus,
    scheduledAt: String(value.scheduled_at), startedAt: String(value.started_at),
    finishedAt: value.finished_at === null ? null : String(value.finished_at),
    traceId: value.trace_id === null ? null : String(value.trace_id),
    reportPath: value.report_path === null ? null : String(value.report_path),
    sourceCount: Number(value.source_count), warningCount: Number(value.warning_count),
    durationMs: value.duration_ms === null ? null : Number(value.duration_ms),
    errorMessage: value.error_message === null ? null : String(value.error_message),
    inputTokens: Number(value.input_tokens), outputTokens: Number(value.output_tokens),
    cacheReadTokens: Number(value.cache_read_tokens), cacheWriteTokens: Number(value.cache_write_tokens),
    reasoningTokens: Number(value.reasoning_tokens), cost: Number(value.cost),
    costCurrency: value.cost_currency === null || value.cost_currency === undefined
      ? "USD"
      : String(value.cost_currency),
  };
}
