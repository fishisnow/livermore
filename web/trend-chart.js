let chart = null;

const INTRADAY_PRICE = "#2f6fed";
const INTRADAY_AVERAGE = "#e6a817";

const BANDS = {
  shortUp: "#2896FF",
  shortDown: "#0000FF",
  shortFlat: "#87CEEB",
  longUp: "#E3C46A",
  longDown: "#D4A85A",
  longFlat: "#D8C27A",
};

export function renderTrendChart(container, model, options) {
  if (!window.echarts) throw new Error("图表组件没有加载。");
  if (!chart || chart.getDom() !== container) {
    chart?.dispose();
    chart = window.echarts.init(container);
    bindTrackpadPan(chart);
  }
  chart.setOption(chartOption(model, options), true);
  fitPriceScale(chart, model);
  chart.off("datazoom");
  chart.on("datazoom", () => fitPriceScale(chart, model));
  return chart;
}

export function resizeTrendChart() {
  chart?.resize();
}

export function disposeTrendChart() {
  chart?.dispose();
  chart = null;
}

export function trendActivity(model, turnoverOnly = false) {
  if (!turnoverOnly && model.volumes.some((value) => value > 0)) {
    return { label: "成交量", values: model.volumes, unit: "" };
  }
  if (model.turnovers?.some((value) => value > 0)) {
    const unit = model.futuCode?.startsWith("HK.") ? "港元" : "元";
    return { label: "成交额", values: model.turnovers, unit };
  }
  return null;
}

function chartOption(model, options) {
  const colors = palette(options);
  if (model.intraday || options.intraday) return intradayOption(model, options, colors);
  const activity = trendActivity(model, options.turnoverOnly);
  const showActivity = options.showVolume && activity;
  const zoomStart = model.dates.length > 80 ? 70 : 0;
  const series = [
    {
      type: "candlestick",
      name: "K线",
      data: model.candles,
      itemStyle: {
        color: "transparent",
        color0: colors.down,
        borderColor: colors.up,
        borderColor0: colors.down,
      },
      barMaxWidth: 14,
      z: 4,
    },
  ];
  if (options.showBands) {
    series.push(
      line("短期上轨", model.shortA, colors.shortFlat, 2),
      line("短期下轨", model.shortB, colors.shortFlat, 2),
      line("", model.shortAUp, colors.shortUp, 3),
      line("", model.shortADown, colors.shortDown, 3),
      line("", model.shortBUp, colors.shortUp, 3),
      line("", model.shortBDown, colors.shortDown, 3),
      line("长期上轨", model.longA, colors.longFlat, 2),
      line("长期下轨", model.longB, colors.longFlat, 2),
      line("", model.longAUp, colors.longUp, 3),
      line("", model.longADown, colors.longDown, 3),
      line("", model.longBUp, colors.longUp, 3),
      line("", model.longBDown, colors.longDown, 3),
      stick("短期上升", model.shortStickUp, colors.shortUp),
      stick("短期下降", model.shortStickDown, colors.shortDown),
      stick("短期震荡", model.shortStickFlat, colors.shortFlat),
      stick("长期上升", model.longStickUp, colors.longUp),
      stick("长期下降", model.longStickDown, colors.longDown),
      stick("长期震荡", model.longStickFlat, colors.longFlat),
    );
  }
  if (options.showMA) {
    series.push(
      line("MA5", model.ma5, colors.ma5, 5),
      line("MA10", model.ma10, colors.ma10, 5),
      line("MA20", model.ma20, colors.ma20, 5),
    );
  }
  if (showActivity) {
    series.push({
      type: "bar",
      name: activity.label,
      xAxisIndex: 1,
      yAxisIndex: 1,
      data: activity.values.map((value, index) => {
        const candle = model.candles[index];
        const rising = candle ? candle[1] >= candle[0] : true;
        return { value, itemStyle: { color: rising ? colors.up : colors.down, opacity: 0.45 } };
      }),
      barMaxWidth: 14,
    });
  }
  return {
    animation: false,
    legend: { show: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross" },
      backgroundColor: colors.tooltip,
      borderColor: colors.line,
      textStyle: { color: colors.ink, fontSize: 12 },
      formatter: (params) => tooltip(params, model, colors, activity),
    },
    grid: showActivity
      ? [
          { left: 12, right: 58, top: 16, bottom: 168 },
          { left: 12, right: 58, height: 96, bottom: 36 },
        ]
      : [{ left: 12, right: 58, top: 16, bottom: 36 }],
    xAxis: showActivity
      ? [categoryAxis(model.dates, colors, false), categoryAxis(model.dates, colors, true, 1)]
      : [categoryAxis(model.dates, colors, true)],
    yAxis: showActivity
      ? [priceAxis(colors), { gridIndex: 1, scale: true, axisLabel: { show: false }, splitLine: { show: false } }]
      : [priceAxis(colors)],
    dataZoom: insideDataZoom(showActivity, zoomStart, 100),
    series,
  };
}

function intradayOption(model, options, colors) {
  const prices = model.linePrices ?? model.candles.map((candle) => candle[1]);
  const vwap = model.vwap ?? [];
  const base = Number(model.prevClose);
  const useChange = Number.isFinite(base) && base > 0;
  const priceAxisIndex = useChange ? 1 : 0;
  const activity = trendActivity(model, options.turnoverOnly);
  const showActivity = options.showVolume && activity;
  const priceColor = options.moyu ? colors.up : INTRADAY_PRICE;
  const averageColor = options.moyu ? colors.muted : INTRADAY_AVERAGE;
  const series = [
    {
      type: "line",
      name: "股价",
      yAxisIndex: priceAxisIndex,
      data: prices,
      smooth: true,
      showSymbol: false,
      connectNulls: false,
      lineStyle: { width: 2, color: priceColor },
      areaStyle: { color: priceColor, opacity: options.moyu ? 0.08 : 0.12 },
      z: 3,
    },
  ];
  if (vwap.some((value) => value != null)) {
    series.push({
      type: "line",
      name: "均价",
      yAxisIndex: priceAxisIndex,
      data: vwap,
      smooth: true,
      showSymbol: false,
      connectNulls: false,
      lineStyle: { width: 1.5, color: averageColor },
      z: 2,
    });
  }
  if (useChange) {
    series.push({
      type: "line",
      name: "昨收",
      yAxisIndex: priceAxisIndex,
      data: new Array(model.dates.length).fill(base),
      showSymbol: false,
      lineStyle: { type: "dashed", width: 1, color: colors.muted, opacity: 0.7 },
      z: 1,
    });
  }
  if (showActivity) {
    series.push({
      type: "bar",
      name: activity.label,
      xAxisIndex: 1,
      yAxisIndex: useChange ? 2 : 1,
      data: activity.values,
      barMaxWidth: 6,
      itemStyle: { color: colors.up, opacity: 0.35 },
    });
  }
  const yAxis = useChange ? [changeAxis(colors), { ...priceAxis(colors), gridIndex: 0 }] : [priceAxis(colors)];
  if (showActivity) {
    yAxis.push({ gridIndex: 1, scale: true, axisLabel: { show: false }, splitLine: { show: false } });
  }
  const side = { left: useChange ? 64 : 12, right: 64 };
  return {
    animation: false,
    legend: { show: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross" },
      backgroundColor: colors.tooltip,
      borderColor: colors.line,
      textStyle: { color: colors.ink, fontSize: 12 },
      formatter: (params) => intradayTooltip(params, model, colors, activity),
    },
    grid: showActivity
      ? [
          { ...side, top: 16, bottom: 168 },
          { ...side, height: 96, bottom: 36 },
        ]
      : [{ ...side, top: 16, bottom: 36 }],
    xAxis: showActivity
      ? [intradayCategoryAxis(model, colors, true), intradayCategoryAxis(model, colors, false, 1)]
      : [intradayCategoryAxis(model, colors, true)],
    yAxis,
    dataZoom: insideDataZoom(showActivity, 0, 100),
    series,
  };
}

/** 触控板/滚轮：左右滑平移时间轴；按住 Ctrl/⌘ + 滚轮缩放。 */
function insideDataZoom(showActivity, start, end) {
  return [{
    type: "inside",
    xAxisIndex: showActivity ? [0, 1] : [0],
    start,
    end,
    filterMode: "filter",
    zoomOnMouseWheel: "ctrl",
    moveOnMouseWheel: false,
    moveOnMouseMove: true,
    preventDefaultMouseMove: true,
  }];
}

function bindTrackpadPan(chart) {
  const zr = chart.getZr();
  const onWheel = (event) => {
    const native = event?.event;
    if (!native || native.ctrlKey || native.metaKey) return;
    const dx = native.deltaX;
    const dy = native.deltaY;
    if (!dx || Math.abs(dx) <= Math.abs(dy) * 0.6) return;
    native.preventDefault();
    const opt = chart.getOption().dataZoom?.[0];
    if (!opt) return;
    const span = (opt.end ?? 100) - (opt.start ?? 0);
    const shift = (dx / Math.max(chart.getWidth(), 1)) * span;
    let nextStart = (opt.start ?? 0) + shift;
    let nextEnd = (opt.end ?? 100) + shift;
    if (nextStart < 0) {
      nextEnd -= nextStart;
      nextStart = 0;
    }
    if (nextEnd > 100) {
      nextStart -= nextEnd - 100;
      nextEnd = 100;
    }
    if (nextStart < 0) nextStart = 0;
    chart.dispatchAction({ type: "dataZoom", start: nextStart, end: nextEnd, dataZoomIndex: 0 });
  };
  zr.off("mousewheel", onWheel);
  zr.on("mousewheel", onWheel);
}

function line(name, data, color, z) {
  return {
    type: "line",
    name,
    data,
    smooth: true,
    showSymbol: false,
    connectNulls: false,
    silent: !name,
    lineStyle: { width: 1.5, color },
    emphasis: { disabled: true },
    z,
  };
}

function stick(name, data, color) {
  return {
    type: "custom",
    name,
    data,
    silent: true,
    renderItem: (_params, api) => {
      const top = api.coord([api.value(0), api.value(1)]);
      const bottom = api.coord([api.value(0), api.value(2)]);
      return {
        type: "line",
        shape: { x1: top[0], y1: top[1], x2: bottom[0], y2: bottom[1] },
        style: { stroke: color, lineWidth: 2, opacity: 0.8 },
      };
    },
    z: 1,
  };
}

function intradayCategoryAxis(model, colors, showLabel, gridIndex) {
  const axis = categoryAxis(model.dates, colors, showLabel, gridIndex);
  const labels = model.intradayAxisLabels ?? {};
  axis.axisLabel = {
    show: showLabel,
    color: colors.muted,
    fontSize: 11,
    interval: 0,
    hideOverlap: false,
    formatter: (value) => labels[String(value).slice(11, 16)] ?? "",
  };
  return axis;
}

function categoryAxis(dates, colors, showLabel, gridIndex) {
  return {
    type: "category",
    data: dates,
    ...(gridIndex === undefined ? {} : { gridIndex }),
    boundaryGap: true,
    axisLine: { lineStyle: { color: colors.line } },
    axisLabel: { show: showLabel, color: colors.muted, fontSize: 11, hideOverlap: true },
    splitLine: { show: false },
  };
}

function priceAxis(colors) {
  return {
    scale: true,
    position: "right",
    axisLabel: { color: colors.muted, fontSize: 11 },
    splitLine: { lineStyle: { color: colors.line, opacity: 0.45 } },
  };
}

function changeAxis(colors) {
  return {
    scale: true,
    gridIndex: 0,
    position: "left",
    axisLabel: {
      color: colors.muted,
      fontSize: 11,
      formatter: (value) => formatChangePct(value),
    },
    axisPointer: {
      label: { formatter: ({ value }) => formatChangePct(value) },
    },
    splitLine: { show: false },
  };
}

function toChangePct(price, base) {
  if (typeof price !== "number" || !Number.isFinite(price) || !(base > 0)) return null;
  return ((price - base) / base) * 100;
}

function formatChangePct(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  const text = Math.abs(number) < 0.005 ? "0.00" : number.toFixed(2);
  return `${number > 0 ? "+" : ""}${text}%`;
}

/** 以当日最高价与最低价的中点为中心，向两侧等距展开。不把昨收拉进范围。 */
function intradayPriceBounds(prices) {
  const traded = prices.filter((value) => typeof value === "number");
  if (!traded.length) return null;
  const high = Math.max(...traded);
  const low = Math.min(...traded);
  const mid = (high + low) / 2;
  const half = Math.max((high - low) / 2, high * 0.002, 0.01);
  const span = half * 1.08;
  return { min: mid - span, max: mid + span };
}

function fitPriceScale(chart, model) {
  if (model.intraday) {
    const prices = (model.linePrices ?? []).filter((value) => typeof value === "number");
    const base = Number(model.prevClose);
    const hasBase = Number.isFinite(base) && base > 0;
    const bounds = intradayPriceBounds(prices);
    if (!bounds) return;
    chart.setOption({
      yAxis: hasBase
        ? [
            { min: toChangePct(bounds.min, base), max: toChangePct(bounds.max, base) },
            { min: bounds.min, max: bounds.max },
          ]
        : [{ min: bounds.min, max: bounds.max }],
    });
    return;
  }
  const zoom = chart.getOption().dataZoom?.[0] ?? {};
  const from = Math.max(0, Math.floor(model.dates.length * (zoom.start ?? 0) / 100));
  const to = Math.min(model.dates.length, Math.ceil(model.dates.length * (zoom.end ?? 100) / 100));
  let min = Infinity;
  let max = -Infinity;
  for (let index = from; index < to; index += 1) {
    const candle = model.candles[index];
    if (candle) {
      min = Math.min(min, candle[2]);
      max = Math.max(max, candle[3]);
    }
    for (const key of ["shortA", "shortB", "longA", "longB"]) {
      const value = model[key]?.[index];
      if (typeof value === "number") {
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) return;
  const pad = (max - min) * 0.08;
  chart.setOption({ yAxis: [{ min: min - pad, max: max + pad }] });
}

function intradayTooltip(params, model, colors, activity) {
  const rows = Array.isArray(params) ? params : [params];
  const row = rows.find((item) => item.seriesName === "股价") ?? rows[0];
  if (!row) return "";
  const price = Number(model.linePrices?.[row.dataIndex] ?? row.data);
  if (!Number.isFinite(price)) return "";
  const base = Number(model.prevClose);
  const change = Number.isFinite(base) && base > 0 ? toChangePct(price, base) : null;
  const tone = change == null ? colors.ink : change >= 0 ? colors.up : colors.down;
  const avg = model.vwap?.[row.dataIndex];
  const amount = activity?.values[row.dataIndex];
  const changeText = change == null ? "—" : formatChangePct(change);
  return [
    `<div style="min-width:168px">`,
    `<strong>${model.dates[row.dataIndex] ?? ""}</strong>`,
    rowText("价格", formatPrice(price), tone),
    rowText("涨跌幅", changeText, tone),
    avg != null ? rowText("均价", formatPrice(avg), colors.ink) : "",
    activity && amount != null ? rowText(activity.label, formatActivity(amount) + activity.unit, colors.ink) : "",
    `</div>`,
  ].join("");
}

function tooltip(params, model, colors, activity) {
  const row = Array.isArray(params) ? params[0] : params;
  if (!row) return "";
  const candle = model.candles[row.dataIndex];
  if (!candle) return "";
  const [open, close, low, high] = candle;
  const previous = row.dataIndex > 0 ? model.candles[row.dataIndex - 1]?.[1] : open;
  const change = previous ? ((close - previous) / previous) * 100 : 0;
  const tone = close >= previous ? colors.up : colors.down;
  const amount = activity?.values[row.dataIndex];
  return [
    `<div style="min-width:180px">`,
    `<strong>${model.dates[row.dataIndex]}</strong>`,
    rowText("开盘", formatPrice(open), colors.ink),
    rowText("最高", formatPrice(high), colors.up),
    rowText("最低", formatPrice(low), colors.down),
    rowText("收盘", formatPrice(close), tone),
    rowText("涨跌幅", `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`, tone),
    activity && amount != null ? rowText(activity.label, formatActivity(amount) + activity.unit, colors.ink) : "",
    `</div>`,
  ].join("");
}

function rowText(label, value, color) {
  return `<div style="display:flex;justify-content:space-between;gap:16px"><span style="opacity:.7">${label}</span><span style="color:${color}">${value}</span></div>`;
}

function formatPrice(value) {
  return Number(value).toLocaleString("zh-CN", { maximumFractionDigits: 3 });
}

function formatActivity(value) {
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(2)}亿`;
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)}万`;
  return formatPrice(value);
}

function palette(options) {
  const style = getComputedStyle(document.documentElement);
  const ink = style.getPropertyValue("--ink").trim() || "#161616";
  const muted = style.getPropertyValue("--muted").trim() || "#8f8f8f";
  const line = style.getPropertyValue("--line").trim() || "#e7e7e4";
  const canvas = style.getPropertyValue("--canvas").trim() || "#fff";
  if (options.moyu) {
    const dark = options.dark;
    const up = dark ? "#f4f4f1" : "#161616";
    const down = dark ? "#3f3f3f" : "#d4d4d4";
    return {
      ink, muted, line, tooltip: canvas, up, down,
      shortUp: up, shortDown: down, shortFlat: muted,
      longUp: ink, longDown: muted, longFlat: line,
      ma5: ink, ma10: muted, ma20: down,
    };
  }
  return {
    ink, muted, line, tooltip: canvas,
    up: "#e54545",
    down: "#12a56a",
    ...BANDS,
    ma5: "#6366f1",
    ma10: "#0ea5e9",
    ma20: "#a855f7",
  };
}
