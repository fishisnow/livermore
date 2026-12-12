import { describe, expect, it } from "vitest";
import { holdingTrendReversal } from "../src/market/portfolio-trend.js";
import { buildIntradayTrendChart, buildTrendChart, type TrendBar } from "../src/market/trend-bands.js";

function bars(step: number): TrendBar[] {
  return Array.from({ length: 120 }, (_, index) => {
    const base = 150 + step * index;
    return {
      date: new Date(Date.UTC(2024, 0, index + 1)).toISOString().slice(0, 10),
      open: base,
      high: base + 1,
      low: base - 1,
      close: base + 0.4,
      volume: 1_000,
    };
  });
}

describe("trend bands", () => {
  it("marks an uptrend when the entire short band is above the long band", () => {
    const chart = buildTrendChart(bars(1));
    expect(chart.direction).toBe("up");
    expect(chart.shortStickUp.length).toBeGreaterThan(0);
  });

  it("marks a downtrend when the entire short band is below the long band", () => {
    const chart = buildTrendChart(bars(-1));
    expect(chart.direction).toBe("down");
  });

  it.each([
    { step: 0.01, direction: "up" },
    { step: -0.01, direction: "down" },
  ])("marks an overlapping band with step $step as $direction when both rails agree", ({ step, direction }) => {
    const chart = buildTrendChart(bars(step));
    expect(chart.shortA.at(-1)!).toBeGreaterThan(chart.longB.at(-1)!);
    expect(chart.shortB.at(-1)!).toBeLessThan(chart.longA.at(-1)!);
    expect(chart.direction).toBe(direction);
  });

  it("marks a short band straddling the long band as oscillating", () => {
    const history = bars(0);
    history[history.length - 1] = { ...history.at(-1)!, high: 160, low: 140 };
    const chart = buildTrendChart(history);
    expect(chart.shortA.at(-1)!).toBeGreaterThan(chart.longA.at(-1)!);
    expect(chart.shortB.at(-1)!).toBeLessThan(chart.longB.at(-1)!);
    expect(chart.direction).toBe("flat");
  });

  it("keeps turnover separate from volume", () => {
    const chart = buildTrendChart([{ ...bars(0)[0]!, volume: 0, turnover: 270_299_646_695.251 }]);
    expect(chart.volumes).toEqual([0]);
    expect(chart.turnovers).toEqual([270_299_646_695.251]);
  });

  it("marks identical bands as oscillating", () => {
    const chart = buildTrendChart(bars(0).map((bar) => ({ ...bar, high: bar.open, low: bar.open, close: bar.open })));
    expect(chart.direction).toBe("flat");
  });

  it("returns no direction without bars", () => {
    expect(buildTrendChart([]).direction).toBeNull();
  });

  it("builds intraday line model from rt points", () => {
    const model = buildIntradayTrendChart([
      { time: "2026-11-23 09:31:00", price: 10, avgPrice: 10, volume: 100, turnover: 1000 },
      { time: "2026-11-23 09:32:00", price: 10.2, avgPrice: 10.1, volume: 120, turnover: 1200 },
    ], "SH.600000", 9.8);
    expect(model.intraday).toBe(true);
    expect(model.dates[0]).toBe("2026-11-23 09:30:00");
    expect(model.dates.at(-1)).toBe("2026-11-23 15:00:00");
    expect(model.linePrices?.filter((price) => price != null)).toEqual([10, 10.2]);
    expect(model.intradayAxisLabels?.["15:00"]).toBe("15:00");
    expect(model.direction).toBe("up");
    expect(model.prevClose).toBe(9.8);
  });

  it("does not invent prevClose from vwap or the first trade", () => {
    const model = buildIntradayTrendChart([
      { time: "2026-11-23 09:31:00", price: 10, avgPrice: 10, volume: 100, turnover: 1000 },
      { time: "2026-11-23 09:32:00", price: 10.2, avgPrice: 10.1, volume: 120, turnover: 1200 },
    ]);
    expect(model.prevClose).toBeNull();
  });

  it("does not leave an empty A-share slot at 13:00", () => {
    const model = buildIntradayTrendChart([
      { time: "2026-11-23 11:30:00", price: 10, avgPrice: 10, volume: 1, turnover: 1 },
      { time: "2026-11-23 13:00:00", price: 10.1, avgPrice: 10.05, volume: 1, turnover: 1 },
      { time: "2026-11-23 13:01:00", price: 10.2, avgPrice: 10.1, volume: 1, turnover: 1 },
    ], "SH.600000");
    const lunch = model.dates.indexOf("2026-11-23 11:30:00");
    expect(model.dates[lunch + 1]).toBe("2026-11-23 13:01:00");
    expect(model.linePrices?.[lunch]).toBe(10);
    expect(model.linePrices?.[lunch + 1]).toBe(10.2);
    expect(model.dates.some((date) => date.endsWith("13:00:00"))).toBe(false);
  });

  it("joins the Hong Kong lunch break at 12:00 and 13:00", () => {
    const model = buildIntradayTrendChart([
      { time: "2026-11-23 12:00:00", price: 20, avgPrice: 20, volume: 1, turnover: 1 },
      { time: "2026-11-23 13:00:00", price: 20.1, avgPrice: 20.05, volume: 1, turnover: 1 },
      { time: "2026-11-23 13:01:00", price: 20.2, avgPrice: 20.1, volume: 1, turnover: 1 },
    ], "HK.00700");
    const lunch = model.dates.indexOf("2026-11-23 12:00:00");
    expect(model.dates[lunch + 1]).toBe("2026-11-23 13:01:00");
    expect(model.linePrices?.[lunch]).toBe(20);
    expect(model.linePrices?.[lunch + 1]).toBe(20.2);
    expect(model.intradayAxisLabels?.["12:00"]).toBe("12:00/13:00");
    expect(model.dates.some((date) => date.endsWith("13:00:00"))).toBe(false);
    expect(model.dates.at(-1)).toBe("2026-11-23 16:00:00");
  });
});

describe("latest candle position relative to MA5", () => {
  it.each([
    { open: 102, close: 105, expected: "above" },
    { open: 98, close: 95, expected: "below" },
    { open: 99, close: 105, expected: null },
    { open: 101, close: 105, expected: null },
    { open: 102, close: 100, expected: null },
  ])("classifies open $open and close $close as $expected", ({ open, close, expected }) => {
    const history = bars(0).slice(0, 5).map((bar) => ({ ...bar, open: 100, close: 100, low: 90, high: 110 }));
    history[4] = { ...history[4]!, open, close };
    expect(buildTrendChart(history).ma5Position).toBe(expected);
  });

  it("requires at least five candles", () => {
    expect(buildTrendChart(bars(1).slice(0, 4)).ma5Position).toBeNull();
  });
});

describe("holding trend reversals", () => {
  const chart = buildTrendChart(bars(-0.25));
  const shortUpper = chart.shortA.at(-1)!;
  const longUpper = chart.longA.at(-1)!;

  function quote(latestPrice: number) {
    return { latestPrice, lastCheckedAt: "2025-01-01T01:00:00.000Z" };
  }

  it("prioritizes a strong reversal above the long upper track", () => {
    expect(holdingTrendReversal(chart, quote(longUpper + 0.01))).toBe("strong");
  });

  it("shows a weak reversal above the short upper track through the long upper track", () => {
    expect(holdingTrendReversal(chart, quote(shortUpper + 0.01))).toBe("weak");
    expect(holdingTrendReversal(chart, quote(longUpper))).toBe("weak");
  });

  it("requires a strict break above the short upper track and a downtrend", () => {
    expect(holdingTrendReversal(chart, quote(shortUpper))).toBeNull();
    expect(holdingTrendReversal(buildTrendChart(bars(0)), quote(longUpper + 100))).toBeNull();
    expect(holdingTrendReversal(buildTrendChart(bars(1)), quote(longUpper + 100))).toBeNull();
  });

  it("falls back to the latest candle when the stored quote is missing or older", () => {
    const history = bars(-0.25);
    const close = (shortUpper + longUpper) / 2;
    history[history.length - 1] = { ...history.at(-1)!, open: close, high: close + 1, low: close - 1, close };
    const chartWithBreakout = buildTrendChart(history);
    expect(holdingTrendReversal(chartWithBreakout)).toBe("weak");
    expect(holdingTrendReversal(chartWithBreakout, {
      latestPrice: longUpper + 1,
      lastCheckedAt: "2023-12-31T01:00:00.000Z",
    })).toBe("weak");
  });
});
