import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { InvestmentDatabase } from "../src/storage/database.js";
import { parseTavilyKeyList, parseTavilyKeyPoolInput, parseTavilyKeysFromEnv } from "../src/tavily/keys.js";
import { probeTavilyKeys } from "../src/tavily/probe.js";
import type { HttpMcpSession } from "../src/mcp/http-mcp.js";
import { getTavilyKeyPool, listConfiguredTavilyKeys } from "../src/tavily/pool.js";
import { isTavilyQuotaExhausted, isTavilyToolFailure, shouldPersistKeyRejection } from "../src/tavily/quota.js";
import { McpConfigError, updateMcpServer } from "../src/mcp/registry.js";

describe("Tavily key pool", () => {
  it("parses multiple keys from env", () => {
    expect(parseTavilyKeysFromEnv({
      TAVILY_API_KEYS: "k1\nk2,k3",
      TAVILY_API_KEY: "k1",
    })).toEqual(["k1", "k2", "k3"]);
    expect(parseTavilyKeyList("a;b\nc")).toEqual(["a", "b", "c"]);
  });

  it("round-robins keys and skips exhausted keys for the month", () => {
    const database = new InvestmentDatabase(":memory:");
    const config = loadConfig({ TAVILY_API_KEYS: "alpha,beta,gamma" });
    updateMcpServer(database, "tavily", { apiKeys: ["alpha", "beta", "gamma"], enabled: true });
    const pool = getTavilyKeyPool(database, config);
    expect(listConfiguredTavilyKeys(database, config)).toEqual(["alpha", "beta", "gamma"]);
    expect(pool.pickKey()).toBe("alpha");
    expect(pool.pickKey()).toBe("beta");
    pool.markExhausted("beta");
    expect(pool.pickKey()).toBe("gamma");
    expect(pool.pickKey()).toBe("alpha");
    database.close();
  });

  it("allows multi-key textarea without 500-char total limit", () => {
    const keys = Array.from({ length: 6 }, (_, index) => `k${index}-${"x".repeat(80)}`);
    const input = keys.join("\n");
    expect(input.length).toBeGreaterThan(500);
    expect(parseTavilyKeyPoolInput(input)).toEqual(keys);
    const database = new InvestmentDatabase(":memory:");
    expect(updateMcpServer(database, "tavily", { apiKey: input })).toBeDefined();
    database.close();
  });

  it("still rejects single keys longer than 500 characters", () => {
    expect(() => parseTavilyKeyPoolInput("x".repeat(501))).toThrow("第 1 个 Key");
    const database = new InvestmentDatabase(":memory:");
    expect(() => updateMcpServer(database, "tavily", { apiKey: "x".repeat(501) })).toThrow(McpConfigError);
    database.close();
  });

  it("probes each Tavily key and reports unavailable ones", async () => {
    const server = {
      id: "tavily",
      endpoint: "https://mcp.tavily.com/mcp/",
      authQueryParam: "tavilyApiKey",
    } as const;
  const seen: string[] = [];
    const fake = (endpoint: URL): HttpMcpSession => ({
      async connect() { seen.push(endpoint.searchParams.get("tavilyApiKey") || ""); },
      async listToolDescriptors() {
        const key = endpoint.searchParams.get("tavilyApiKey");
        if (key === "bad-key") throw new Error("Monthly usage limit exceeded");
        return [{ name: "tavily_search", description: "", inputSchema: {} }];
      },
      async callTool() { return { content: [] }; },
      async close() {},
    });
    const report = await probeTavilyKeys({
      id: "tavily",
      name: "Tavily",
      endpoint: server.endpoint,
      enabled: true,
      apiKey: "good-key",
      apiKeysJson: null,
      authQueryParam: "tavilyApiKey",
      description: "",
      briefingSearch: true,
      tools: [],
      lastError: null,
      createdAt: "",
      updatedAt: "",
    }, ["good-key", "bad-key", "good-key-2"], { open: fake });
    expect(seen).toEqual(["good-key", "bad-key", "good-key-2"]);
    expect(report.available).toBe(2);
    expect(report.keys.find((item) => item.index === 2)?.ok).toBe(false);
  });

  it("detects quota exhaustion by status code only", () => {
    expect(isTavilyQuotaExhausted("Monthly usage limit exceeded")).toBe(false);
    expect(isTavilyQuotaExhausted("HTTP 429 too many requests")).toBe(false);
    expect(shouldPersistKeyRejection("HTTP 429 too many requests")).toBe(false);
    const planExhausted = '{"error":"Search failed","status":432}';
    expect(isTavilyQuotaExhausted(planExhausted)).toBe(true);
    expect(shouldPersistKeyRejection(planExhausted)).toBe(true);
    expect(isTavilyQuotaExhausted("query ok")).toBe(false);
  });

  it("does not treat a successful search body as a tool error", () => {
    const payload = JSON.stringify({
      query: "gold price today",
      results: [{
        title: "Gold price",
        url: "https://example.com/gold",
        content: "GDP growth accelerated to 4.3%, exceeding expectations. Strong inflation may limit the gains in the short term.",
      }],
      request_id: "bfc592ab-29b0-47a8-9893-9b0e9278da16",
    });
    expect(isTavilyToolFailure(false, [{ type: "text", text: payload }])).toBe(false);
    expect(isTavilyQuotaExhausted(payload)).toBe(false);
  });

  it("treats Tavily 432 JSON tool payloads as quota failures", () => {
    const payload = JSON.stringify({
      error: "Search failed",
      status: 432,
      detail: { error: "This request exceeds your plan's set usage limit. Please upgrade your plan or contact support@tavily.com" },
    });
    expect(isTavilyToolFailure(false, [{ type: "text", text: payload }])).toBe(true);
  });
});