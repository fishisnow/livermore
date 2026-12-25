import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const READ_ONLY_COMMANDS = new Set([
  "version",
  "check",
  "quote",
  "basicinfo",
  "snapshot",
  "kline",
  "history-kline",
  "ticker",
  "rt-data",
  "order-book",
  "depth",
  "rank",
  "option",
  "broker",
  "capital",
  "company",
  "corporate-actions",
  "economic-calendar",
  "financials",
  "ipo-list",
  "option-data",
  "plate",
  "research",
  "search",
  "shareholders",
  "short",
  "valuation",
  "watchlist",
  "future-info",
  "market-state",
  "combo-option-quote",
  "referencefuture-list",
  "stock-screen",
  "warrant-screen",
  "option-screen",
  "trading-days",
  "unusual",
  "anomaly",
]);

const BLOCKED_COMMANDS = new Set([
  "order",
  "sim",
  "crypto",
  "account",
  "position",
  "deal",
  "update",
  "config",
]);

export const futuCliMaxArgumentLength = 4_096;
const stockScreenJsonFlags = new Set(["--screen-queries", "--retrieve-queries", "--sort", "--sorts"]);

export function resolveFutuCliPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.FUTU_CLI?.trim();
  if (fromEnv) return fromEnv;
  return path.join(homedir(), ".futu", "bin", "futu");
}

export function assertReadOnlyFutuArgs(args: string[]): string[] {
  const cleaned = args.map((item) => item.trim()).filter(Boolean);
  if (cleaned.length === 0) throw new Error("请提供 futu 子命令，例如 quote HK.00700。");
  if (cleaned.some((item) => /[;&|`$<>]/.test(item))) {
    throw new Error("futu 参数包含不允许的字符。");
  }
  const command = cleaned[0]!;
  if (BLOCKED_COMMANDS.has(command) || (command === "auth" && cleaned[1] !== "status")) {
    throw new Error("Livermore 只允许只读 futu 查询，不能下单、改账户或执行登录安装。");
  }
  if (command !== "auth" && !READ_ONLY_COMMANDS.has(command)) {
    throw new Error(`不支持的 futu 子命令：${command}`);
  }
  for (const [index, item] of cleaned.entries()) {
    const isScreenJson = command === "stock-screen" && stockScreenJsonFlags.has(cleaned[index - 1] ?? "");
    if (item.length > (isScreenJson ? futuCliMaxArgumentLength : 200)) {
      throw new Error("futu 参数过长。stock-screen 的 JSON 值应作为对应标志后的单独参数。");
    }
  }
  if (command === "watchlist") {
    const actionIndex = cleaned.findIndex((item) => item === "--action" || item.startsWith("--action="));
    if (actionIndex >= 0) {
      const action = cleaned[actionIndex] === "--action" ? cleaned[actionIndex + 1] : cleaned[actionIndex]!.slice("--action=".length);
      if (action && action !== "list") {
        throw new Error("Livermore 只允许查看自选股，不能增删或移动。");
      }
    }
  }
  if (!cleaned.includes("--source")) cleaned.push("--source", "skill");
  return cleaned;
}

export async function runFutuCli(args: string[], options: { timeoutMs?: number } = {}): Promise<string> {
  const executable = resolveFutuCliPath();
  try {
    await access(executable);
  } catch {
    throw new Error("未找到 futu CLI。请先安装到 ~/.futu/bin/futu，并执行 futu auth login。");
  }
  const safeArgs = assertReadOnlyFutuArgs(args);
  try {
    const { stdout, stderr } = await execFileAsync(executable, safeArgs, {
      timeout: options.timeoutMs ?? 45_000,
      maxBuffer: 4_000_000,
      env: process.env,
    });
    return [stdout, stderr].filter(Boolean).join("\n").trim() || "(futu 无输出)";
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const detail = [failure.stdout, failure.stderr, failure.message].filter(Boolean).join("\n").trim();
    throw new Error(detail || "futu 命令执行失败。");
  }
}
