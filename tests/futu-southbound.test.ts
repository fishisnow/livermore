import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import { queryHkSouthboundFlow } from "../src/market/futu-southbound.js";

function testConfig(): AppConfig {
  const { privateKey } = generateKeyPairSync("ed25519");
  return {
    futuOpenApiAppKey: "app-key",
    futuOpenApiPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    futuOpenApiSignAlg: "Ed25519",
  } as AppConfig;
}

describe("Hong Kong southbound flow client", () => {
  it("rejects mainland symbols", async () => {
    await expect(queryHkSouthboundFlow(testConfig(), ["600519.SH"])).rejects.toThrow("只支持港股代码");
  });

  it("reports missing OpenAPI credentials without calling the network", async () => {
    const result = await queryHkSouthboundFlow({} as AppConfig, ["00700.HK"]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("Livermore 设置");
    expect(result.rows).toEqual([]);
  });

  it("maps latest southbound net buy amounts for Hong Kong stocks", async () => {
    const result = await queryHkSouthboundFlow(testConfig(), ["00700.HK", "HK.09988"], {
      today: "2026-12-23",
      nowMs: 1782357937000,
      nonce: "nonce-1",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/stock-connect/flow")) {
          const amount = url.includes("HK.00700") ? "794637178.639" : "-1200000.5";
          return new Response(JSON.stringify({
            ret_code: 0,
            data: {
              latest_daily_data: true,
              day: { shares: url.includes("HK.00700") ? 2317616 : -8000, amount, rank: 1 },
            },
          }), { status: 200 });
        }
        if (url.includes("/stock-connect/hold-ratio")) {
          const positive = url.includes("HK.00700");
          return new Response(JSON.stringify({
            ret_code: 0,
            data: {
              items: [{
                timestamp: Date.parse("2026-12-23T00:00:00+08:00") / 1000,
                hold_shares: 1095008914,
                hold_ratio: "12.04",
                net_buy_shares: positive ? 2317616 : -8000,
                net_buy_amount: positive ? "794637178.638" : "-1200000.5",
                close_price: "344",
              }],
            },
          }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
    });

    expect(result.success).toBe(true);
    expect(result.amountKind).toBe("net");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      symbol: "00700.HK",
      futuCode: "HK.00700",
      asOf: "2026-12-23",
      isToday: true,
      netBuyAmount: 794637178.638,
      netBuyShares: 2317616,
      netDirection: "inflow",
      rank: 1,
    });
    expect(result.rows[1]).toMatchObject({
      symbol: "09988.HK",
      netDirection: "outflow",
      netBuyAmount: -1200000.5,
    });
  });

  it("marks stale southbound dates when the latest record is not today", async () => {
    const result = await queryHkSouthboundFlow(testConfig(), ["00700"], {
      today: "2026-12-23",
      nowMs: 1782357937000,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/stock-connect/flow")) {
          return new Response(JSON.stringify({
            ret_code: 0,
            data: { latest_daily_data: false, day: { shares: 100, amount: "2000" } },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          ret_code: 0,
          data: {
            items: [{
              timestamp: Date.parse("2026-12-22T00:00:00+08:00") / 1000,
              net_buy_shares: 100,
              net_buy_amount: "2000",
            }],
          },
        }), { status: 200 });
      },
    });

    expect(result.rows[0]).toMatchObject({
      symbol: "00700.HK",
      asOf: "2026-12-22",
      isToday: false,
      latestDailyData: false,
    });
    expect(result.rows[0]?.message).toContain("尚未更新到 2026-12-23");
  });
});
