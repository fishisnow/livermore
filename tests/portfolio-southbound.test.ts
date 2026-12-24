import { beforeEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import {
  attachHkSouthboundInflows,
  displayedSouthboundNetInflow,
  resetPortfolioSouthboundCache,
} from "../src/market/portfolio-southbound.js";
import type { HkSouthboundFlowResult } from "../src/market/futu-southbound.js";

const config = { futuOpenApiAppKey: "app-key" } as AppConfig;

function flowResult(rows: HkSouthboundFlowResult["rows"]): HkSouthboundFlowResult {
  return {
    source: "futu-openapi",
    amountUnit: "CNY",
    amountKind: "net",
    note: "",
    success: true,
    rows,
  };
}

describe("portfolio Hong Kong southbound display", () => {
  beforeEach(() => resetPortfolioSouthboundCache());

  it("shows southbound net buy only for today or the previous Hong Kong trading day", () => {
    const thursday = new Date("2026-12-24T04:00:00.000Z");
    expect(displayedSouthboundNetInflow({ asOf: "2026-12-24", netBuyAmount: 12 }, thursday)).toBe(12);
    expect(displayedSouthboundNetInflow({ asOf: "2026-12-23", netBuyAmount: -8 }, thursday)).toBe(-8);
    expect(displayedSouthboundNetInflow({ asOf: "2026-12-22", netBuyAmount: 3 }, thursday)).toBeNull();
  });

  it("fills Hong Kong holdings with southbound net buy and leaves A-shares unchanged", async () => {
    const positions = [
      { symbol: "600519.SH", mainNetInflow: -100_000 },
      { symbol: "HK00700", mainNetInflow: null },
      { symbol: "02513.HK", mainNetInflow: null },
    ];
    const attached = await attachHkSouthboundInflows(config, positions, {
      now: new Date("2026-12-24T04:00:00.000Z"),
      query: async (_config, symbols) => {
        expect(symbols).toEqual(["00700.HK", "02513.HK"]);
        return flowResult([
          { symbol: "00700.HK", futuCode: "HK.00700", asOf: "2026-12-23", isToday: false, netBuyAmount: 794_637_178.638, netDirection: "inflow", recentDays: [] },
          { symbol: "02513.HK", futuCode: "HK.02513", asOf: "2026-12-23", isToday: false, netBuyAmount: -12_000_000, netDirection: "outflow", recentDays: [] },
        ]);
      },
    });

    expect(attached[0]).toEqual(positions[0]);
    expect(attached[1]).toMatchObject({
      symbol: "HK00700",
      mainNetInflow: 794_637_178.638,
      mainNetInflowKind: "southbound",
      mainNetInflowAsOf: "2026-12-23",
    });
    expect(attached[2]).toMatchObject({
      symbol: "02513.HK",
      mainNetInflow: -12_000_000,
      mainNetInflowKind: "southbound",
    });
  });

  it("reuses cached southbound amounts within the ttl", async () => {
    let calls = 0;
    const query = async () => {
      calls += 1;
      return flowResult([
        { symbol: "00700.HK", futuCode: "HK.00700", asOf: "2026-12-24", isToday: true, netBuyAmount: 1, netDirection: "inflow", recentDays: [] },
      ]);
    };
    const positions = [{ symbol: "00700.HK", mainNetInflow: null }];
    const now = new Date("2026-12-24T04:00:00.000Z");
    await attachHkSouthboundInflows(config, positions, { now, query, ttlMs: 60_000 });
    await attachHkSouthboundInflows(config, positions, { now: new Date(now.getTime() + 1_000), query, ttlMs: 60_000 });
    expect(calls).toBe(1);
  });
});
