const FUTU_CONTENT_BASE = "https://ai-news-search.futunn.com";
const ALLOWED_PATHS = new Set(["/news_search", "/stock_feed"]);

export async function fetchFutuSkillContent(input: {
  path: string;
  query?: Record<string, string>;
  userAgent?: string;
}): Promise<string> {
  const pathname = input.path.startsWith("/") ? input.path : `/${input.path}`;
  if (!ALLOWED_PATHS.has(pathname)) {
    throw new Error("只允许查询富途内容接口 /news_search 与 /stock_feed。");
  }
  const url = new URL(pathname, FUTU_CONTENT_BASE);
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) throw new Error(`无效查询参数：${key}`);
    url.searchParams.set(key, value);
  }
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": input.userAgent?.trim() || "futunn-news-search/0.0.2 (Skill)",
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`富途内容接口返回 HTTP ${response.status}：${text.slice(0, 500)}`);
  }
  return text.slice(0, 50_000);
}
