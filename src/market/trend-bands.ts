export interface TrendBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover?: number;
}

export type TrendDirection = "up" | "down" | "flat";
export type Ma5Position = "above" | "below";

export interface TrendChartModel {
  intraday?: boolean;
  linePrices?: Array<number | null>;
  vwap?: Array<number | null>;
  /** 分时横轴需要显示的时刻，值为轴上的文案。 */
  intradayAxisLabels?: Record<string, string>;
  prevClose?: number | null;
  dates: string[];
  candles: Array<[number, number, number, number]>;
  volumes: number[];
  turnovers: number[];
  ma5: Array<number | null>;
  ma10: Array<number | null>;
  ma20: Array<number | null>;
  shortA: Array<number | null>;
  shortB: Array<number | null>;
  longA: Array<number | null>;
  longB: Array<number | null>;
  shortAUp: Array<number | null>;
  shortADown: Array<number | null>;
  shortBUp: Array<number | null>;
  shortBDown: Array<number | null>;
  longAUp: Array<number | null>;
  longADown: Array<number | null>;
  longBUp: Array<number | null>;
  longBDown: Array<number | null>;
  shortStickUp: Array<[string, number, number]>;
  shortStickDown: Array<[string, number, number]>;
  shortStickFlat: Array<[string, number, number]>;
  longStickUp: Array<[string, number, number]>;
  longStickDown: Array<[string, number, number]>;
  longStickFlat: Array<[string, number, number]>;
  direction: TrendDirection | null;
  ma5Position: Ma5Position | null;
}

export interface IntradayPoint {
  time: string;
  price: number;
  avgPrice: number | null;
  volume: number;
  turnover: number;
}

export type IntradayMarket = "cn" | "hk" | "us";

const INTRADAY_SESSIONS: Record<IntradayMarket, Array<[string, string]>> = {
  // 午休两端重合：A 股 11:30/13:00，港股 12:00/13:00。下午第一笔从 13:01 开始。
  cn: [["09:30", "11:30"], ["13:01", "15:00"]],
  hk: [["09:30", "12:00"], ["13:01", "16:00"]],
  us: [["09:30", "16:00"]],
};

const INTRADAY_AXIS: Record<IntradayMarket, Record<string, string>> = {
  cn: { "09:30": "09:30", "10:30": "10:30", "11:30": "11:30/13:00", "14:00": "14:00", "15:00": "15:00" },
  hk: { "09:30": "09:30", "10:30": "10:30", "12:00": "12:00/13:00", "14:00": "14:00", "16:00": "16:00" },
  us: { "09:30": "09:30", "11:00": "11:00", "12:30": "12:30", "14:00": "14:00", "16:00": "16:00" },
};

export function intradayMarketOf(code: string | undefined): IntradayMarket {
  if (code?.startsWith("HK.")) return "hk";
  if (code?.startsWith("US.")) return "us";
  return "cn";
}

/** 午休后的 13:00 与上午收盘重合，画到下午第一分钟 13:01。 */
function intradaySlotMinute(market: IntradayMarket, minute: string): string {
  if ((market === "cn" || market === "hk") && minute === "13:00") return "13:01";
  return minute;
}

export function intradaySessionMinutes(market: IntradayMarket): string[] {
  const minutes: string[] = [];
  for (const [start, end] of INTRADAY_SESSIONS[market]) {
    const [startHour, startMinute] = start.split(":").map(Number);
    const [endHour, endMinute] = end.split(":").map(Number);
    let cursor = startHour! * 60 + startMinute!;
    const last = endHour! * 60 + endMinute!;
    while (cursor <= last) {
      const hour = Math.floor(cursor / 60);
      const minute = cursor % 60;
      minutes.push(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
      cursor += 1;
    }
  }
  return minutes;
}

export function buildIntradayTrendChart(
  points: IntradayPoint[],
  code?: string,
  prevClose?: number | null,
): TrendChartModel {
  if (points.length === 0) throw new Error("暂无分时数据。");
  const market = intradayMarketOf(code);
  const session = intradaySessionMinutes(market);
  const slots = new Set(session);
  const day = points[0]!.time.slice(0, 10);
  const byMinute = new Map<string, IntradayPoint>();
  for (const point of points) {
    const minute = intradaySlotMinute(market, point.time.slice(11, 16));
    if (slots.has(minute)) byMinute.set(minute, point);
  }
  const dates = session.map((minute) => `${day} ${minute}:00`);
  const linePrices = session.map((minute) => byMinute.get(minute)?.price ?? null);
  const vwap = session.map((minute) => byMinute.get(minute)?.avgPrice ?? null);
  const candles = linePrices.map((price) => [price ?? 0, price ?? 0, price ?? 0, price ?? 0] as [number, number, number, number]);
  const volumes = session.map((minute) => byMinute.get(minute)?.volume ?? 0);
  const turnovers = session.map((minute) => byMinute.get(minute)?.turnover ?? 0);
  const emptyLine = () => new Array<number | null>(session.length).fill(null);
  const traded = linePrices.filter((price): price is number => price != null);
  const first = traded[0] ?? points[0]!.price;
  const last = traded.at(-1) ?? points.at(-1)!.price;
  const direction: TrendDirection | null = last > first ? "up" : last < first ? "down" : "flat";
  const previousClose = typeof prevClose === "number" && Number.isFinite(prevClose) && prevClose > 0
    ? prevClose
    : null;
  return {
    intraday: true,
    linePrices,
    vwap,
    prevClose: previousClose,
    intradayAxisLabels: INTRADAY_AXIS[market],
    dates,
    candles,
    volumes,
    turnovers,
    ma5: emptyLine(),
    ma10: emptyLine(),
    ma20: emptyLine(),
    shortA: emptyLine(),
    shortB: emptyLine(),
    longA: emptyLine(),
    longB: emptyLine(),
    shortAUp: emptyLine(),
    shortADown: emptyLine(),
    shortBUp: emptyLine(),
    shortBDown: emptyLine(),
    longAUp: emptyLine(),
    longADown: emptyLine(),
    longBUp: emptyLine(),
    longBDown: emptyLine(),
    shortStickUp: [],
    shortStickDown: [],
    shortStickFlat: [],
    longStickUp: [],
    longStickDown: [],
    longStickFlat: [],
    direction,
    ma5Position: null,
  };
}

export function buildTrendChart(bars: TrendBar[]): TrendChartModel {
  const dates = bars.map((bar) => bar.date);
  const candles = bars.map((bar) => [bar.open, bar.close, bar.low, bar.high] as [number, number, number, number]);
  const volumes = bars.map((bar) => bar.volume);
  const turnovers = bars.map((bar) => bar.turnover ?? 0);
  const highs = bars.map((bar) => bar.high);
  const lows = bars.map((bar) => bar.low);
  const ma5 = movingAverage(bars, 5);
  const shortA = ema(highs, 24);
  const shortB = ema(lows, 23);
  const longA = ema(highs, 89);
  const longB = ema(lows, 90);
  const shortUp: boolean[] = [];
  const shortDown: boolean[] = [];
  const shortFlat: boolean[] = [];
  const shortInside: boolean[] = [];
  const shortOrdered: boolean[] = [];
  const longUp: boolean[] = [];
  const longDown: boolean[] = [];
  const longFlat: boolean[] = [];
  const longInside: boolean[] = [];
  const longOrdered: boolean[] = [];

  for (let index = 0; index < bars.length; index += 1) {
    const close = bars[index]?.close ?? null;
    const shortState = bandState(close, shortA[index] ?? null, shortB[index] ?? null, index > 0 ? shortA[index - 1] ?? null : null, index > 0 ? shortB[index - 1] ?? null : null);
    shortOrdered.push(shortState.ordered);
    shortInside.push(shortState.inside);
    shortUp.push(shortState.up);
    shortDown.push(shortState.down);
    shortFlat.push(shortState.flat);
    const longState = bandState(close, longA[index] ?? null, longB[index] ?? null, index > 0 ? longA[index - 1] ?? null : null, index > 0 ? longB[index - 1] ?? null : null);
    longOrdered.push(longState.ordered);
    longInside.push(longState.inside);
    longUp.push(longState.up);
    longDown.push(longState.down);
    longFlat.push(longState.flat);
  }

  return {
    dates,
    candles,
    volumes,
    turnovers,
    ma5,
    ma10: movingAverage(bars, 10),
    ma20: movingAverage(bars, 20),
    shortA,
    shortB,
    longA,
    longB,
    shortAUp: mask(shortA, shortUp),
    shortADown: mask(shortA, shortDown),
    shortBUp: mask(shortB, shortUp),
    shortBDown: mask(shortB, shortDown),
    longAUp: mask(longA, longUp),
    longADown: mask(longA, longDown),
    longBUp: mask(longB, longUp),
    longBDown: mask(longB, longDown),
    shortStickUp: sticks(dates, shortA, shortB, shortOrdered, shortInside, shortUp),
    shortStickDown: sticks(dates, shortA, shortB, shortOrdered, shortInside, shortDown),
    shortStickFlat: sticks(dates, shortA, shortB, shortOrdered, shortInside, shortFlat),
    longStickUp: sticks(dates, longA, longB, longOrdered, longInside, longUp),
    longStickDown: sticks(dates, longA, longB, longOrdered, longInside, longDown),
    longStickFlat: sticks(dates, longA, longB, longOrdered, longInside, longFlat),
    direction: compareBands(shortA.at(-1), shortB.at(-1), longA.at(-1), longB.at(-1)),
    ma5Position: candleBodyPosition(bars.at(-1), ma5.at(-1)),
  };
}

function candleBodyPosition(bar: TrendBar | undefined, average: number | null | undefined): Ma5Position | null {
  if (!bar || average == null) return null;
  if (bar.open > average && bar.close > average) return "above";
  if (bar.open < average && bar.close < average) return "below";
  return null;
}

function bandState(
  close: number | null,
  upper: number | null,
  lower: number | null,
  previousUpper: number | null,
  previousLower: number | null,
): { ordered: boolean; inside: boolean; up: boolean; down: boolean; flat: boolean } {
  const ready = upper !== null && lower !== null && close !== null;
  const ordered = ready && upper > lower;
  const inside = ready && close < upper && close > lower;
  const comparable = ready && previousUpper !== null && previousLower !== null;
  const up = comparable && upper > previousUpper && lower > previousLower;
  const down = comparable && upper < previousUpper && lower < previousLower;
  const flat = ready && !up && !down;
  return { ordered, inside, up, down, flat };
}

function compareBands(
  shortA: number | null | undefined,
  shortB: number | null | undefined,
  longA: number | null | undefined,
  longB: number | null | undefined,
): TrendDirection | null {
  if (shortA == null || shortB == null || longA == null || longB == null) return null;
  const shortUpper = Math.max(shortA, shortB);
  const shortLower = Math.min(shortA, shortB);
  const longUpper = Math.max(longA, longB);
  const longLower = Math.min(longA, longB);
  if (shortUpper > longUpper && shortLower > longLower) return "up";
  if (shortUpper < longUpper && shortLower < longLower) return "down";
  return "flat";
}

function ema(values: number[], period: number): Array<number | null> {
  const actualPeriod = Math.min(period, values.length);
  if (actualPeriod === 0) return [];
  const multiplier = 2 / (actualPeriod + 1);
  const result: Array<number | null> = [];
  for (let index = 0; index < values.length; index += 1) {
    if (index < actualPeriod - 1) {
      const slice = values.slice(0, index + 1);
      result.push(slice.reduce((sum, value) => sum + value, 0) / slice.length);
      continue;
    }
    if (index === actualPeriod - 1) {
      const slice = values.slice(index - actualPeriod + 1, index + 1);
      result.push(slice.reduce((sum, value) => sum + value, 0) / slice.length);
      continue;
    }
    const previous = result[index - 1];
    result.push(previous === null || previous === undefined ? values[index]! : (values[index]! - previous) * multiplier + previous);
  }
  return result;
}

function movingAverage(bars: TrendBar[], period: number): Array<number | null> {
  return bars.map((_, index) => {
    if (index < period - 1) return null;
    let sum = 0;
    for (let offset = 0; offset < period; offset += 1) sum += bars[index - offset]!.close;
    return Number((sum / period).toFixed(4));
  });
}

function mask(values: Array<number | null>, flags: boolean[]): Array<number | null> {
  return values.map((value, index) => flags[index] ? value : null);
}

function sticks(
  dates: string[],
  upper: Array<number | null>,
  lower: Array<number | null>,
  ordered: boolean[],
  inside: boolean[],
  active: boolean[],
): Array<[string, number, number]> {
  const points: Array<[string, number, number]> = [];
  for (let index = 0; index < upper.length; index += 1) {
    const top = upper[index];
    const bottom = lower[index];
    const date = dates[index];
    if (!date || !ordered[index] || inside[index] || !active[index] || top == null || bottom == null) continue;
    points.push([date, top, bottom]);
  }
  return points;
}
