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
});
