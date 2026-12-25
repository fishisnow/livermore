import { describe, expect, it } from "vitest";
import { assertReadOnlyFutuArgs } from "../src/market/futu-cli.js";

describe("read-only Futu CLI guard", () => {
  it("allows quote and unusual queries", () => {
    expect(assertReadOnlyFutuArgs(["quote", "HK.00700", "--format", "json"])).toEqual([
      "quote", "HK.00700", "--format", "json", "--source", "skill",
    ]);
    expect(assertReadOnlyFutuArgs(["unusual", "capital-flows", "US.NVDA"])[0]).toBe("unusual");
    expect(assertReadOnlyFutuArgs(["auth", "status", "--format", "json"])[1]).toBe("status");
  });

  it("blocks trading, login, and watchlist writes", () => {
    expect(() => assertReadOnlyFutuArgs(["order", "buy", "US.AAPL", "1"])).toThrow(/只读/);
    expect(() => assertReadOnlyFutuArgs(["sim", "order", "buy", "US.AAPL", "1"])).toThrow(/只读/);
    expect(() => assertReadOnlyFutuArgs(["auth", "login"])).toThrow(/只读/);
    expect(() => assertReadOnlyFutuArgs(["watchlist", "--action", "add", "US.AAPL"])).toThrow(/自选股/);
  });

  it("accepts an intact stock screen filter with all three selection criteria", () => {
    const queries = JSON.stringify([
      { simple_field_query: { simple_field: 1, screen_value_list: [3] } },
      { simple_property_query: { property: { name: 2301 }, lower: { value: 50_000_000_000_000, includes: false } } },
      { cumulative_property_query: { property: { name: 3102, days: 1 }, lower: { value: 3000, includes: false } } },
      { indicator_positional_query: { position: 1, period: 11, first_indicator: 71, first_indicator_name: 71, period_type: 11, first_indicator_params: [5], intervals: [{ lower: { value: 15000, includes: false } }] } },
    ]);
    expect(queries.length).toBeGreaterThan(200);
    expect(assertReadOnlyFutuArgs(["stock-screen", "--screen-queries", queries])[2]).toBe(queries);
    expect(() => assertReadOnlyFutuArgs(["quote", queries])).toThrow(/过长/);
  });
});
