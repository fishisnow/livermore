import { describe, expect, it } from "vitest";
import { queryIndustryPanorama } from "../src/market/market-breadth-proxy.js";

describe("market breadth proxy", () => {
  it("normalizes upstream industry records", async () => {
    const result = await queryIndustryPanorama({
      now: Date.now(),
      fetchImpl: async (input) => {
        expect(String(input)).toContain("/market_breadth?limit=1");
        return json({
          success: true,
          data: {
            dates: ["2026-11-26"],
            records: [
              { date: "2026-11-26", breadth_type: "industry", sector: "半导体", total_count: 120, breadth_pct: 62.5 },
              { date: "2026-11-26", breadth_type: "index", sector: "沪深300", total_count: 300, breadth_pct: 55 },
            ],
          },
        });
      },
    });
    expect(result).toMatchObject({
      success: true,
      dates: ["2026-11-26"],
    });
    expect(result.records).toHaveLength(2);
    expect(result.records[0]).toMatchObject({ sector: "半导体", breadth_pct: 62.5, breadth_type: "industry" });
  });

  it("reports upstream errors without throwing", async () => {
    const result = await queryIndustryPanorama({
      fetchImpl: async () => json({ success: false, error: "unavailable" }),
    });
    expect(result).toMatchObject({ success: false, message: "unavailable", records: [] });
  });
});

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}