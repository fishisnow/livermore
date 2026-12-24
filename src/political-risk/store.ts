import { parseRiskPresentation, type RiskPresentation } from "./presentation.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WatchStore } from "../watch/store.js";

export type RiskOrigin = "user" | "chat" | "portfolio" | "briefing";
export interface RiskInput {
  title: string;
  question: string;
  impact: string;
  severity: number;
  sourceUrl?: string;
  marketSlug?: string;
  adverseOutcome?: "Yes" | "No";
  affectedAssets?: string[];
  initialAssessment?: string;
  originalEvent?: string;
  presentation?: RiskPresentation;
  presentationUpdatedAt?: string;
}
export interface PoliticalRisk extends RiskInput {
  id: string;
  watchId: string;
  origin: RiskOrigin;
  createdAt: string;
}
export interface MarketSnapshot {
  at: string;
  question: string;
  yes: number | null;
  no: number | null;
  liquidity: number | null;
  volume: number | null;
  endDate: string | null;
  closed: boolean;
  resolution: string | null;
  rules?: string;
  eventSlug?: string;
  error?: string;
}
export class PoliticalRiskError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}
export class PoliticalRiskStore {
  constructor(private readonly db: DatabaseSync, private readonly watches: WatchStore) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS political_risks (
        id TEXT PRIMARY KEY,
        title_key TEXT NOT NULL UNIQUE,
        watch_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        created_at TEXT NOT NULL,
        input_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS political_risk_snapshots (
        risk_id TEXT NOT NULL REFERENCES political_risks(id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        PRIMARY KEY (risk_id, at)
      );
    `);
  }
  list(): PoliticalRisk[] {
    return this.db.prepare("SELECT * FROM political_risks ORDER BY created_at DESC").all().map(mapRisk);
  }
  get(id: string): PoliticalRisk | undefined {
    const row = this.db.prepare("SELECT * FROM political_risks WHERE id = ?").get(id);
    return row ? mapRisk(row) : undefined;
  }
  create(raw: unknown, origin: RiskOrigin): { risk: PoliticalRisk; created: boolean; linked?: boolean } {
    const input = parsePoliticalRiskInput(raw);
    const titleKey = normalizedEvent(input.title);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.list().find(risk =>
        normalizedEvent(risk.title) === titleKey ||
        (input.originalEvent && risk.originalEvent && normalizedEvent(input.originalEvent) === normalizedEvent(risk.originalEvent)) ||
        (input.marketSlug && risk.marketSlug === input.marketSlug && risk.adverseOutcome === input.adverseOutcome));
      if (existing) {
        const linked = !existing.marketSlug && Boolean(input.marketSlug);
        const risk = linked ? this.bindMarket(existing.id, input) : existing;
        this.db.exec("COMMIT");
        return { risk, created: false, linked };
      }
      const at = new Date().toISOString();
      if (input.presentation) input.presentationUpdatedAt = at;
      const id = randomUUID();
      const watch = this.watches.insertWatch({
        title: input.title, question: input.question,
        rationale: `政治风险：${input.impact}。跟踪政策进程、关键日期、潜在投资影响和反向证据。${input.sourceUrl ? " 初始来源：" + input.sourceUrl : ""}`,
        origin: origin === "user" ? "user" : "ai",
        scope: { focus: ["政治事件进程", "投资影响"], symbols: input.affectedAssets ?? [], sectors: [], queries: [] },
      });
      this.watches.activate(watch.id, at);
      this.db.prepare("INSERT INTO political_risks VALUES (?, ?, ?, ?, ?, ?)").run(id, titleKey, watch.id, origin, at, JSON.stringify(input));
      this.db.exec("COMMIT");
      return { risk: { ...input, id, watchId: watch.id, origin, createdAt: at }, created: true };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  bindMarket(id: string, raw: unknown): PoliticalRisk {
    const risk = this.get(id);
    if (!risk) throw new PoliticalRiskError("风险不存在。", 404);
    if (risk.marketSlug) throw new PoliticalRiskError("此风险已关联预测市场。");
    const binding = raw as Pick<RiskInput, "marketSlug" | "adverseOutcome">;
    const input = parsePoliticalRiskInput({ ...risk, marketSlug: binding?.marketSlug, adverseOutcome: binding?.adverseOutcome });
    if (!input.marketSlug) throw new PoliticalRiskError("请选择预测市场。");
    this.db.prepare("UPDATE political_risks SET input_json = ? WHERE id = ?").run(JSON.stringify(input), id);
    return { ...risk, ...input };
  }
  updatePresentation(watchId: string, raw: unknown): void {
    const update = parseRiskPresentation(raw);
    if (!update) return;
    this.db.prepare("UPDATE political_risks SET input_json = json_patch(input_json, ?) WHERE watch_id = ?")
      .run(JSON.stringify({ presentation: update, presentationUpdatedAt: new Date().toISOString() }), watchId);
  }
  snapshots(id: string, limit = 90): MarketSnapshot[] {
    return this.db.prepare("SELECT snapshot_json FROM political_risk_snapshots WHERE risk_id = ? ORDER BY at DESC LIMIT ?").all(id, limit)
      .map(row => JSON.parse(String(row.snapshot_json)) as MarketSnapshot);
  }
  saveSnapshot(id: string, snapshot: MarketSnapshot): MarketSnapshot | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare(`SELECT snapshot_json FROM political_risk_snapshots
        WHERE risk_id = ? AND json_extract(snapshot_json, '$.error') IS NULL ORDER BY at DESC LIMIT 1`).get(id);
      const inserted = this.db.prepare("INSERT OR IGNORE INTO political_risk_snapshots VALUES (?, ?, ?)").run(id, snapshot.at, JSON.stringify(snapshot));
      this.db.exec("COMMIT");
      return previous && Number(inserted.changes) > 0 ? JSON.parse(String(previous.snapshot_json)) : undefined;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  detail(risk: PoliticalRisk) {
    const hourly = this.snapshots(risk.id, 48);
    const daily = this.db.prepare(`SELECT snapshot_json FROM political_risk_snapshots
      WHERE risk_id = ? AND at IN (
        SELECT MAX(at) FROM political_risk_snapshots WHERE risk_id = ? AND json_extract(snapshot_json, '$.error') IS NULL
        GROUP BY substr(at, 1, 10) ORDER BY MAX(at) DESC LIMIT 90
      ) ORDER BY at DESC`).all(risk.id, risk.id).map(row => JSON.parse(String(row.snapshot_json)) as MarketSnapshot);
    const watch = this.watches.getWatch(risk.watchId);
    return {
      ...risk, status: watch?.status ?? "ended",
      snapshots: hourly, dailySnapshots: daily,
      narrative: watch?.state.currentNarrative ?? null,
      lastCheckedAt: watch?.lastCheckedAt ?? null,
      signals: this.watches.listSignals(risk.watchId, 10),
      research: this.watches.listRuns(risk.watchId, 7),
    };
  }
}
function mapRisk(row: Record<string, unknown>): PoliticalRisk {
  return { ...JSON.parse(String(row.input_json)), id: String(row.id), watchId: String(row.watch_id), origin: row.origin, createdAt: String(row.created_at) };
}
export function normalizedEvent(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

export function parsePoliticalRiskInput(raw: unknown): RiskInput {
  if (!raw || typeof raw !== "object") throw new PoliticalRiskError("缺少风险信息。");
  const value = raw as Record<string, unknown>;
  const required = (key: string, label: string) => {
    const text = typeof value[key] === "string" ? value[key].trim() : "";
    if (!text || text.length > 2000) throw new PoliticalRiskError(`请填写${label}（最多 2000 字）。`);
    return text;
  };
  const severity = Number(value.severity);
  if (!Number.isInteger(severity) || severity < 1 || severity > 5) throw new PoliticalRiskError("影响程度应为 1–5。");
  let marketSlug = typeof value.marketSlug === "string" ? value.marketSlug.trim() : "";
  if (marketSlug.startsWith("https://")) {
    const url = new URL(marketSlug);
    if (url.hostname !== "polymarket.com" && url.hostname !== "www.polymarket.com") throw new PoliticalRiskError("请使用 Polymarket 链接。");
    marketSlug = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
  }
  if (marketSlug && !/^[a-z0-9-]+$/i.test(marketSlug)) throw new PoliticalRiskError("请输入市场 slug 或 Polymarket 市场链接。");
  const adverseOutcome = value.adverseOutcome;
  if (marketSlug && adverseOutcome !== "Yes" && adverseOutcome !== "No") throw new PoliticalRiskError("请选择不利结果 Yes 或 No。");
  const sourceUrl = typeof value.sourceUrl === "string" ? value.sourceUrl.trim() : "";
  if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) throw new PoliticalRiskError("来源应为 HTTP(S) 链接。");
  const initialAssessment = typeof value.initialAssessment === "string" ? value.initialAssessment.trim().slice(0, 2000) : "";
  const originalEvent = typeof value.originalEvent === "string" ? value.originalEvent.trim().slice(0, 2000) : "";
  const presentation = parseRiskPresentation(value.presentation);
  const presentationUpdatedAt = typeof value.presentationUpdatedAt === "string" && Number.isFinite(Date.parse(value.presentationUpdatedAt)) ? value.presentationUpdatedAt : undefined;
  return {
    title: required("title", "事件名称"), question: required("question", "风险事件及条件"),
    impact: required("impact", "影响路径"), severity,
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(initialAssessment ? { initialAssessment } : {}),
    ...(originalEvent ? { originalEvent } : {}),
    ...(presentation ? { presentation } : {}),
    ...(presentationUpdatedAt ? { presentationUpdatedAt } : {}),
    ...(marketSlug ? { marketSlug, adverseOutcome: adverseOutcome as "Yes" | "No" } : {}),
    affectedAssets: Array.isArray(value.affectedAssets) ? value.affectedAssets.filter((item): item is string => typeof item === "string").map(item => item.trim()).filter(Boolean).slice(0, 30) : [],
  };
}
