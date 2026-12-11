import { existsSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AppConfig } from "../config.js";
import {
  futuKlineScriptPath,
  futuIndicatorScriptPath,
  futuNewsScriptPath,
  futuSnapshotScriptPath,
  queryFutuMarket,
  queryFutuNews,
} from "../market/futu-client.js";
import { queryEastmoneyMainFundFlow, queryEastmoneyMainFundFlowRank } from "../market/eastmoney-fund-flow.js";
import { isMainlandSecurity, normalizeSecurityCode } from "../market/normalized-market.js";
import { projectRoot, projectSkillsDirectory, reportsDirectory, resourceRoot } from "../project-paths.js";
import type { InvestmentDatabase, TaskName } from "../storage/database.js";
import {
  getTaskSettings,
  isBuiltinTaskName,
  listTaskNames,
  resolveTaskQuery,
  scheduleDescription,
  titleForTask,
} from "../tasks/task-settings.js";

export interface SkillDescriptor {
  name: string;
  description: string;
  path: string;
  location: string;
}

export interface RuntimeToolHooks {
  onSkillRead?: (name: string, content: string) => void;
  onFundFlowResult?: (symbols: string[], result: unknown) => void;
  onFutuResult?: (symbols: string[], result: unknown) => void;
  onFutuNewsResult?: (keywords: string[], result: unknown) => void;
}

let skillCache: { expiresAt: number; value: SkillDescriptor[] } | undefined;

const listRunsParameters = Type.Object({
  task: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 120,
    description: "Task id (market-briefing / ai-industry-chain / portfolio-risk-check / custom-<uuid>) or the exact title from 研究任务, e.g. A股主力流入前十.",
  })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
});

const getRunParameters = Type.Object({
  runId: Type.String({ minLength: 4, description: "Full run ID or a unique leading prefix." }),
  includeReport: Type.Optional(Type.Boolean()),
});

const skillParameters = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
});

const securityListParameters = Type.Object({
  symbols: Type.Array(Type.String({ minLength: 2, maxLength: 30 }), {
    minItems: 1,
    maxItems: 50,
  }),
});

const fundFlowRankParameters = Type.Object({
  direction: Type.Union([
    Type.Literal("inflow"),
    Type.Literal("outflow"),
  ], { description: "inflow ranks by main-force net inflow descending. outflow ranks by main-force net inflow ascending, so the largest net outflow is first." }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "How many ranked securities to return. Defaults to 20." })),
});

const futuNewsParameters = Type.Object({
  keywords: Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
    minItems: 1,
    maxItems: 10,
  }),
  maxCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
});

export function createRuntimeTools(
  config: AppConfig,
  database: InvestmentDatabase,
  hooks: RuntimeToolHooks = {},
): AgentTool<any>[] {
  const tools: AgentTool<any>[] = [
    {
      name: "list_research_tasks",
      label: "List research tasks",
      description: "List every local scheduled research task configured in 研究任务, including built-in briefings/risk checks and user-created custom tasks. Returns task id, title, enabled schedule, modes, and the latest run summary. Use this before list_task_runs when the user names a custom task by title.",
      parameters: Type.Object({}),
      async execute() {
        const tasks = listTaskNames(database).map((task) => {
          const settings = getTaskSettings(database, task, config.timezone);
          const latest = database.listRuns(1, task)[0];
          return {
            task,
            title: titleForTask(database, task),
            kind: isBuiltinTaskName(task) ? "builtin" : "custom",
            enabled: settings.enabled,
            timezone: settings.timezone,
            weekdays: settings.weekdays,
            times: settings.times,
            schedule: scheduleDescription(settings),
            latestRun: latest ? {
              id: latest.id,
              status: latest.status,
              mode: latest.mode,
              startedAt: latest.startedAt,
              finishedAt: latest.finishedAt,
              reportPath: latest.reportPath,
            } : null,
          };
        });
        return textResult(JSON.stringify({ tasks }, null, 2));
      },
    },
    {
      name: "list_task_runs",
      label: "List task runs",
      description: "List recent local research-task runs, including built-in market briefing / AI industry chain / portfolio risk-check and any custom task from 研究任务. Filter with task id or the task title. Returns status, timing, item count, warnings, token usage, cost, and trace ID.",
      parameters: listRunsParameters,
      async execute(_id, rawParams) {
        const params = rawParams as { task?: string; limit?: number };
        let task: TaskName | undefined;
        if (params.task) {
          const resolved = resolveTaskQuery(database, params.task);
          if ("error" in resolved) return textResult(resolved.error, true);
          task = resolved.task;
        }
        const runs = database.listRuns(params.limit ?? 10, task).map((run) => ({
          ...run,
          title: titleForTask(database, run.task as TaskName),
        }));
        return textResult(JSON.stringify(runs, null, 2));
      },
    },
    {
      name: "list_portfolio_positions",
      label: "List portfolio positions",
      description: "List the user's locally maintained portfolio positions and their latest saved risk-check snapshot. This is read-only.",
      parameters: Type.Object({}),
      async execute() {
        return textResult(JSON.stringify(database.listPositions(), null, 2));
      },
    },
    {
      name: "get_task_run",
      label: "Get task run",
      description: "Inspect one local research-task run (built-in or custom) and optionally read its generated Markdown report.",
      parameters: getRunParameters,
      async execute(_id, rawParams) {
        const params = rawParams as { runId: string; includeReport?: boolean };
        const matches = database.listRuns(200).filter((run) => run.id.startsWith(params.runId));
        if (matches.length === 0) return textResult(`No task run matches ${params.runId}.`, true);
        if (matches.length > 1) return textResult(`Run prefix is ambiguous: ${matches.map((run) => run.id).join(", ")}`, true);
        const run = matches[0]!;
        let report: string | undefined;
        if (params.includeReport && run.reportPath) report = await readLocalReport(run.reportPath);
        return textResult(JSON.stringify({
          ...run,
          title: titleForTask(database, run.task as TaskName),
          ...(report ? { report } : {}),
        }, null, 2));
      },
    },
    {
      name: "read_investment_watch",
      label: "Read investment watch history",
      description: "Read matching local radar observations, including their baseline, market expectations, recent Signals and latest check status. Use for follow-ups on a tracked security or thesis. Supply one security code, company name, or short topic keyword.",
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 120 }) }),
      async execute(_id, rawParams) {
        const query = (rawParams as { query: string }).query.trim();
        if (!query) return textResult("Specify a security code, company name, or topic keyword.", true);
        const keyword = query.toLowerCase();
        const symbol = normalizeSecurityCode(/^\d{1,4}$/.test(query) ? `HK.${query}` : query);
        const watches = database.watches.listByStatus(["active", "paused", "ended"])
          .filter((watch) => [watch.title, watch.question, ...watch.scope.focus].some((value) => value.toLowerCase().includes(keyword))
            || watch.scope.symbols.some((value) => symbol !== undefined && normalizeSecurityCode(value) === symbol))
          .slice(0, 3)
          .map((watch) => {
            const run = database.watches.latestRun(watch.id);
            const { knownEvidence, ...state } = watch.state;
            return {
              id: watch.id,
              question: watch.question,
              rationale: watch.rationale,
              status: watch.status,
              lastCheckedAt: watch.lastCheckedAt,
              state: { ...state, baselineSources: state.baselineSources.slice(0, 5) },
              signals: database.watches.listSignals(watch.id, 5).map((signal) => ({
                ...signal,
                sources: signal.sources.slice(0, 3),
              })),
              latestRun: run ? {
                status: run.status,
                finishedAt: run.finishedAt,
                summary: run.summary,
                search: run.coverage.search,
                judgment: run.coverage.judgment,
                windowEnd: run.coverage.windowEnd,
                evidence: run.coverage.evidence?.slice(0, 5),
              } : null,
            };
          });
        return textResult(JSON.stringify({ query, watches }, null, 2));
      },
    },
    {
      name: "query_a_share_main_fund_flow",
      label: "Query A-share main fund flow",
      description: "Query mainland A-share/ETF main-force net inflow and super-large/large/medium/small order details from East Money data center (data.eastmoney.com 资金流向). Do not use this tool for latest price, daily change, RSI, MACD, Hong Kong securities, or other market fields.",
      parameters: securityListParameters,
      async execute(_id, rawParams) {
        const params = rawParams as { symbols: string[] };
        const symbols = [...new Set(params.symbols.map((symbol) => normalizeSecurityCode(symbol) ?? symbol))];
        const invalid = symbols.filter((symbol) => !isMainlandSecurity(symbol));
        if (invalid.length > 0) {
          return textResult(`Only mainland SH/SZ/BJ symbols are allowed: ${invalid.join(", ")}`, true);
        }
        try {
          const result = await queryEastmoneyMainFundFlow(symbols);
          hooks.onFundFlowResult?.(symbols, result);
          return textResult(JSON.stringify(result, null, 2), !result.success);
        } catch (error) {
          return textResult(errorMessage(error), true);
        }
      },
    } satisfies AgentTool<any>,
    {
      name: "query_a_share_main_fund_flow_rank",
      label: "Query A-share main fund flow rank",
      description: "Rank mainland Shanghai and Shenzhen A-shares by today's East Money main-force net inflow. direction=inflow returns the largest net inflows first; direction=outflow returns the largest net outflows first. Amounts are CNY. Price and daily change in this ranking come from East Money and must not replace Futu quotes. Do not use this tool for a named holding, Hong Kong securities, RSI, or MACD; use query_a_share_main_fund_flow for specific A-share symbols.",
      parameters: fundFlowRankParameters,
      async execute(_id, rawParams) {
        const params = rawParams as { direction: "inflow" | "outflow"; limit?: number };
        try {
          const result = await queryEastmoneyMainFundFlowRank({
            direction: params.direction,
            ...(params.limit === undefined ? {} : { limit: params.limit }),
          });
          return textResult(JSON.stringify(result, null, 2), !result.success);
        } catch (error) {
          return textResult(errorMessage(error), true);
        }
      },
    } satisfies AgentTool<any>,
    ...(existsSync(futuSnapshotScriptPath)
      && existsSync(futuKlineScriptPath)
      && existsSync(futuIndicatorScriptPath) ? [{
      name: "query_futu_market",
      label: "Query Futu market data",
      description: "Query latest price, daily change, and daily-K-line RSI/MACD for A-share and Hong Kong holdings through the installed read-only futuapi skill. Requires a running Futu OpenD and a FUTU_PYTHON environment with futu-api installed.",
      parameters: securityListParameters,
      async execute(_id, rawParams) {
        const params = rawParams as { symbols: string[] };
        try {
          const result = await queryFutuMarket(config, params.symbols);
          hooks.onFutuResult?.(params.symbols, result);
          return textResult(JSON.stringify(result, null, 2));
        } catch (error) {
          return textResult(errorMessage(error), true);
        }
      },
    } satisfies AgentTool<any>] : []),
    ...(existsSync(futuNewsScriptPath) ? [{
      name: "query_futu_news",
      label: "Query Futu holding news",
      description: "Search the latest news, announcements, and ratings related to portfolio holdings through the installed read-only futuapi skill. Use security names returned by query_futu_market as keywords. Query at most 10 holdings per call.",
      parameters: futuNewsParameters,
      async execute(_id, rawParams) {
        const params = rawParams as { keywords: string[]; maxCount?: number };
        try {
          const result = await queryFutuNews(config, params.keywords, params.maxCount ?? 3);
          hooks.onFutuNewsResult?.(params.keywords, result);
          return textResult(JSON.stringify(result, null, 2));
        } catch (error) {
          return textResult(errorMessage(error), true);
        }
      },
    } satisfies AgentTool<any>] : []),
    {
      name: "list_available_skills",
      label: "List Livermore skills",
      description: "List only the skills installed for this Livermore project. These skills are read on demand; global Codex skills are intentionally excluded.",
      parameters: Type.Object({}),
      async execute() {
        const skills = await listSkillDescriptors();
        return textResult(JSON.stringify(skills.map(({ name, description, location }) => ({
          name,
          description,
          location,
          loading: "on-demand",
        })), null, 2));
      },
    },
    {
      name: "read_skill",
      label: "Read installed skill",
      description: "Read one installed SKILL.md by its exact name. Use list_available_skills first and apply only skills relevant to the user's request.",
      parameters: skillParameters,
      async execute(_id, rawParams) {
        const params = rawParams as { name: string };
        const skills = await listSkillDescriptors();
        const matches = skills.filter((skill) => skill.name === params.name);
        if (matches.length === 0) return textResult(`Skill not found: ${params.name}`, true);
        const content = await readFile(matches[0]!.path, "utf8");
        hooks.onSkillRead?.(params.name, content);
        return textResult(content.slice(0, 30_000));
      },
    },
  ];
  return tools;
}

export async function listSkillDescriptors(
  refresh = false,
  root = projectSkillsDirectory,
): Promise<SkillDescriptor[]> {
  const projectScope = root === projectSkillsDirectory;
  if (projectScope && !refresh && skillCache && skillCache.expiresAt > Date.now()) return skillCache.value;
  const files = await findSkillFiles(root);
  const descriptors = await Promise.all(files.map(async (file) => {
    const content = await readFile(file, "utf8");
    const name = frontmatter(content, "name") || path.basename(path.dirname(file));
    const description = frontmatter(content, "description") || firstParagraph(content);
    return {
      name,
      description: description.slice(0, 500),
      path: file,
      location: path.relative(projectRoot, path.dirname(file)),
    };
  }));
  if (projectScope && !descriptors.some((skill) => skill.name === "investment-analysis")) {
    const location = path.join("skills", "investment-analysis");
    const bundledPath = path.join(resourceRoot, location, "SKILL.md");
    if (existsSync(bundledPath)) {
      const content = await readFile(bundledPath, "utf8");
      descriptors.push({ name: "investment-analysis", description: frontmatter(content, "description"), path: bundledPath, location });
    }
  }
  const value = [...new Map(descriptors.map((skill) => [skill.name, skill])).values()]
    .sort((a, b) => a.name.localeCompare(b.name));
  if (projectScope) skillCache = { expiresAt: Date.now() + 5_000, value };
  return value;
}

async function findSkillFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > 7) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isFile() && entry.name === "SKILL.md") files.push(target);
      else if (entry.isDirectory() && (!entry.name.startsWith(".") || entry.name === ".system")) await walk(target, depth + 1);
    }
  }
  await walk(root, 0);
  return files;
}

async function readLocalReport(filename: string): Promise<string> {
  const resolvedReports = await realpath(reportsDirectory);
  const resolvedFile = await realpath(filename);
  const relative = path.relative(resolvedReports, resolvedFile);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Report path is outside data/reports.");
  return (await readFile(resolvedFile, "utf8")).slice(0, 50_000);
}

function frontmatter(content: string, key: string): string {
  const match = content.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match?.[1]?.trim().replace(/^['"]|['"]$/g, "") ?? "";
}

function firstParagraph(content: string): string {
  return content.replace(/^---[\s\S]*?---/, "").split(/\n\s*\n/).find((part) => part.trim())?.trim() ?? "";
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    details: {},
    ...(isError ? { isError: true } : {}),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
