import { beforeEach, describe, expect, it } from "vitest";
import {
  loadPortfolioBarQuotes,
  resetPortfolioBarFlowCache,
  sortPortfolioBarQuotes,
  type PortfolioBarSource,
} from "../src/market/portfolio-bar.js";
import { portfolioQuoteCode } from "../src/market/normalized-market.js";

function position(partial: Partial<PortfolioBarSource> & Pick<PortfolioBarSource, "symbol">): PortfolioBarSource {
  return {
    id: partial.id ?? partial.symbol,
    symbol: partial.symbol,
    latestName: partial.latestName ?? null,
    latestPrice: partial.latestPrice ?? null,
    dayChangePct: partial.dayChangePct ?? null,
    mainNetInflow: partial.mainNetInflow ?? null,
  };
}

describe("portfolio menu bar quotes", () => {
  beforeEach(() => resetPortfolioBarFlowCache());

  it("maps US tickers without changing A-share or Hong Kong codes", () => {
    expect(portfolioQuoteCode("AAPL")).toBe("US.AAPL");
    expect(portfolioQuoteCode("brk.b")).toBe("US.BRK.B");
    expect(portfolioQuoteCode("US.NVDA")).toBe("US.NVDA");
    expect(portfolioQuoteCode("00700.HK")).toBe("HK.00700");
    expect(portfolioQuoteCode("600519.SH")).toBe("SH.600519");
    expect(portfolioQuoteCode("430001.BJ")).toBeUndefined();
  });

  it("sorts by day change descending and leaves missing changes at the bottom", () => {
    const sorted = sortPortfolioBarQuotes([
      { symbol: "B", dayChangePct: -1 },
      { symbol: "C", dayChangePct: null },
      { symbol: "A", dayChangePct: 3.2 },
      { symbol: "D", dayChangePct: 3.2 },
    ]);
    expect(sorted.map((item) => item.symbol)).toEqual(["A", "D", "B", "C"]);
  });

  it("shows the stored main net inflow without calculating another figure", async () => {
    const positions = [
      position({ symbol: "600519.SH", latestName: "贵州茅台", latestPrice: 1400, dayChangePct: 1.2, mainNetInflow: 80_000_000 }),
      position({ symbol: "AAPL", latestName: "苹果", latestPrice: 190, dayChangePct: 2.5, mainNetInflow: null }),
      position({ symbol: "00700.HK", latestName: "腾讯", latestPrice: 380, dayChangePct: -0.4, mainNetInflow: null }),
    ];
    const result = await loadPortfolioBarQuotes(positions);
    expect(result.quotes.map((quote) => quote.symbol)).toEqual(["AAPL", "600519.SH", "00700.HK"]);
    expect(result.quotes.map((quote) => quote.mainNetInflow)).toEqual([null, 80_000_000, null]);
    expect(result.indicesReady).toBe(false);
  });

  it("lists indices in the app order and keeps their displayed main inflow", async () => {
    let calls = 0;
    const first = await loadPortfolioBarQuotes([], {
      waitForIndices: true,
      loadIndices: async () => {
        calls += 1;
        return [
          { symbol: "US..IXIC", name: "纳斯达克综合指数", market: "美股", latest: 15000, dayChangePct: -0.2, mainNetInflow: null },
          { symbol: "SH.000001", name: "上证指数", market: "A股", latest: 3200, dayChangePct: 0.4, mainNetInflow: 1_000_000 },
        ];
      },
    });
    expect(first.indicesReady).toBe(true);
    expect(first.indices.map((item) => [item.name, item.symbol, item.mainNetInflow])).toEqual([
      ["纳斯达克综合指数", "美股 · IXIC", null],
      ["上证指数", "A股 · 000001", 1_000_000],
    ]);

    const cached = await loadPortfolioBarQuotes([], {
      ttlMs: 60_000,
      loadIndices: async () => {
        throw new Error("should use cache");
      },
    });
    expect(cached.indices[1]?.mainNetInflow).toBe(1_000_000);
    expect(calls).toBe(1);
  });

  it("attaches compact intraday previews and skips US names that have no session spark", async () => {
    const seen: string[] = [];
    const spark = { prices: [10, null, 10.4], vwap: [10, 10.1, 10.2], prevClose: 10, times: ["09:31", "09:32", "09:33"] };
    let now = 1_000;
    const loadSparks = async (targets: Array<{ key: string; futuCode: string }>) => {
      seen.push(...targets.map((target) => `${target.key}:${target.futuCode}`));
      return targets.map((target) => ({ key: target.key, intraday: spark }));
    };
    const positions = [
      position({ symbol: "600519.SH", latestName: "贵州茅台", latestPrice: 1400, dayChangePct: 1.2 }),
      position({ symbol: "AAPL", latestName: "苹果", latestPrice: 190, dayChangePct: 0.4 }),
    ];
    const first = await loadPortfolioBarQuotes(positions, {
      now: () => now,
      waitForIndices: true,
      waitForSparks: true,
      sparkTtlMs: 1_000,
      loadSparks,
      loadIndices: async () => [
        { symbol: "US..IXIC", name: "纳斯达克综合指数", market: "美股", latest: 15000, dayChangePct: -0.2 },
        { symbol: "SH.000001", name: "上证指数", market: "A股", latest: 3200, dayChangePct: 0.4 },
      ],
    });
    expect(seen.sort()).toEqual(["600519.SH:SH.600519", "SH.000001:SH.000001"]);
    expect(first.quotes.find((quote) => quote.symbol === "600519.SH")?.intraday).toEqual({
      prices: spark.prices,
      vwap: spark.vwap,
      prevClose: 10,
    });
    expect(first.quotes.find((quote) => quote.symbol === "AAPL")?.intraday).toBeNull();
    expect(first.indices.find((quote) => quote.id === "US..IXIC")?.intraday).toBeNull();
    expect(first.indices.find((quote) => quote.id === "SH.000001")?.intraday?.prices).toEqual(spark.prices);

    now = 1_500;
    await loadPortfolioBarQuotes(positions, {
      now: () => now,
      waitForSparks: true,
      sparkTtlMs: 1_000,
      loadSparks,
      ttlMs: 60_000,
    });
    expect(seen).toHaveLength(2);

    now = 2_500;
    await loadPortfolioBarQuotes(positions, {
      now: () => now,
      waitForSparks: true,
      sparkTtlMs: 1_000,
      loadSparks,
      ttlMs: 60_000,
    });
    expect(seen).toHaveLength(4);
  });
});
