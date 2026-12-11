const AUTH_STATUSES = new Set([401, 403]);

/** 从 JSON status 或 HTTP 状态行取出状态码，不扫描正文用词。 */
export function tavilyStatusCode(message: string): number | null {
  const jsonStatus = message.match(/"status"\s*:\s*(\d{3})\b/);
  if (jsonStatus?.[1]) return Number(jsonStatus[1]);
  const httpStatus = message.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpStatus?.[1]) return Number(httpStatus[1]);
  const labeled = message.match(/\bstatus(?:\s+code)?\s*[:=]?\s*(\d{3})\b/i);
  if (labeled?.[1]) return Number(labeled[1]);
  return null;
}

/** 432 是套餐额度用尽，要写入本月耗尽。429 只是限流。 */
export function isTavilyPlanExhausted(message: string): boolean {
  return tavilyStatusCode(message) === 432;
}

export function isTavilyRateLimited(message: string): boolean {
  return tavilyStatusCode(message) === 429;
}

export function isTavilyQuotaExhausted(message: string): boolean {
  return isTavilyPlanExhausted(message);
}

export function isTavilyAuthRejected(message: string): boolean {
  const status = tavilyStatusCode(message);
  return status !== null && AUTH_STATUSES.has(status);
}

/** 这次请求应换 Key 重试。 */
export function isTavilyKeyRejected(message: string): boolean {
  return isTavilyPlanExhausted(message) || isTavilyRateLimited(message) || isTavilyAuthRejected(message);
}

/** 401/403 或 432 才写入不可用。429 不落库。 */
export function shouldPersistKeyRejection(message: string): boolean {
  return isTavilyAuthRejected(message) || isTavilyPlanExhausted(message);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function toolResultText(content: unknown[]): string {
  return content
    .filter((item): item is { type: "text"; text: string } => Boolean(
      item && typeof item === "object" && "type" in item && item.type === "text" && "text" in item && typeof item.text === "string",
    ))
    .map((item) => item.text)
    .join("\n");
}

function parseToolJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text.trim()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function statusFromPayload(parsed: Record<string, unknown> | null): number | null {
  if (!parsed || typeof parsed.status !== "number" || !Number.isInteger(parsed.status)) return null;
  return parsed.status;
}

function isSearchSuccess(parsed: Record<string, unknown>, status: number | null): boolean {
  if (status !== null && status >= 400) return false;
  return Array.isArray(parsed.results) || typeof parsed.request_id === "string";
}

/** 只根据顶层 JSON status 或错误信息里的 HTTP 状态码判断失败。 */
export function isTavilyToolFailure(_isError: boolean | undefined, content: unknown[]): boolean {
  const text = toolResultText(content);
  const parsed = parseToolJson(text);
  if (parsed) {
    const status = statusFromPayload(parsed);
    if (isSearchSuccess(parsed, status)) return false;
    return status !== null && status >= 400;
  }
  const status = tavilyStatusCode(text);
  return status !== null && status >= 400;
}
