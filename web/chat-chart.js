const numberFormat = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 12 });
const indexColor = new Map([
  ["US..SPX", 0], ["US..IXIC", 1], ["SH.000001", 2], ["SH.000300", 3],
  ["SH.000852", 4], ["SZ.399006", 5], ["SH.000688", 6], ["HK.800000", 7],
  ["HK.800700", 8], ["HK.800804", 9], ["SP500", 0], ["NASDAQ", 1],
]);

function colorIndex(key, count) {
  const symbol = key.toUpperCase();
  if (indexColor.has(symbol)) return indexColor.get(symbol);
  let hash = 2166136261;
  for (const character of symbol) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return (hash >>> 0) % count;
}

function chartElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

export function createChatChart(block) {
  const element = document.createElement("chat-chart");
  element.initialize(block);
  return element;
}

export function refreshChatChartTheme(container) {
  for (const chart of container.querySelectorAll("chat-chart")) chart.applyTheme();
}

class ChatChart extends HTMLElement {
  initialize(block) {
    this.block = block;
    this.dataset.chartId = block.id;
    this.stockBars = block.kind === "bar" && block.rows.length <= 20 &&
      block.rows.every((row) => /\b(?:SH|SZ|BJ|HK)\.\d{5,6}\b/i.test(row[block.xKey]));
    const figure = chartElement("figure", "chat-chart");
    const caption = chartElement("figcaption", "chat-chart-caption");
    caption.append(chartElement("strong", null, block.title));
    if (block.subtitle) caption.append(chartElement("div", "chat-chart-subtitle", block.subtitle));
    this.plot = chartElement("div", "chat-chart-plot");
    if (this.stockBars) this.plot.style.height = `${Math.max(256, block.rows.length * 48 + 42)}px`;
    this.plot.setAttribute("role", "img");
    this.plot.setAttribute("aria-label", `${block.kind === "bar" ? "柱状图" : "折线图"}，${block.series.map(({ label }) => label).join("、")}`);
    this.legend = chartElement("ul", "chat-chart-legend");
    this.legend.setAttribute("aria-label", "图例");
    figure.append(caption, this.plot, this.legend);
    this.append(figure);
  }

  connectedCallback() {
    if (!this.plot) return;
    if (!window.echarts) {
      this.plot.textContent = "图表组件未加载。";
      return;
    }
    this.observer = new ResizeObserver(() => {
      if (!this.isConnected || !this.plot.clientWidth) return;
      if (this.chart) {
        this.chart.resize();
        if (this.stockBars) this.chart.setOption({ yAxis: { axisLabel: this.stockAxisLabel() } });
      } else {
        this.chart = window.echarts.init(this.plot, null, { renderer: "svg" });
        this.applyTheme();
      }
    });
    this.observer.observe(this.plot);
  }

  disconnectedCallback() {
    this.observer?.disconnect();
    this.chart?.dispose();
    this.chart = null;
  }

  stockAxisLabel() {
    const width = Math.min(246, Math.floor(this.plot.clientWidth * 0.48));
    return {
      width,
      formatter: (label) => width < 210 ? label.replace(/\s*([（(].*)$/, "\n$1") : label,
    };
  }

  applyTheme() {
    if (!this.chart) return;
    const styles = getComputedStyle(this);
    const token = (name) => styles.getPropertyValue(name).trim();
    const palette = token("--chat-chart-series").split(/\s+/);
    const colors = this.block.series.map(({ key }) => palette[colorIndex(key, palette.length)]);
    const isBar = this.block.kind === "bar";
    const distinct = new Map();
    const strokes = colors.map((color) => {
      const index = distinct.get(color) ?? 0;
      distinct.set(color, index + 1);
      return ["solid", "dashed", "dotted"][index % 3];
    });
    this.legend.replaceChildren(...this.block.series.map(({ label }, index) => {
      const item = chartElement("li");
      const swatch = chartElement("span", "chat-chart-swatch");
      swatch.style.borderColor = colors[index];
      swatch.style.borderTopStyle = isBar ? "solid" : strokes[index];
      swatch.setAttribute("aria-hidden", "true");
      item.append(swatch, chartElement("span", "chat-chart-legend-label", label));
      return item;
    }));

    const muted = token("--muted");
    const tick = { color: muted, fontSize: 11, hideOverlap: true };
    const { rows, xKey, series } = this.block;
    const categoryAxis = {
      type: "category", data: rows.map((row) => row[xKey]),
      boundaryGap: isBar || rows.length === 1,
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { ...tick, width: 90, overflow: "truncate" },
    };
    const valueAxis = {
      type: "value", scale: !isBar, splitNumber: 5,
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: tick, splitLine: { lineStyle: { color: token("--line") } },
    };
    this.chart.setOption({
      animation: false,
      textStyle: { fontFamily: styles.fontFamily },
      grid: { top: 14, bottom: 8, left: 8, right: 18, containLabel: true },
      xAxis: this.stockBars ? valueAxis : categoryAxis,
      yAxis: this.stockBars ? {
        ...categoryAxis,
        inverse: true,
        axisLabel: { ...tick, interval: 0, hideOverlap: false, overflow: "breakAll", lineHeight: 13, ...this.stockAxisLabel() },
      } : valueAxis,
      tooltip: {
        trigger: "axis", renderMode: "html", confine: true,
        axisPointer: { type: "line", lineStyle: { color: muted, type: "dashed" } },
        backgroundColor: token("--raised"), borderColor: token("--line"),
        textStyle: { color: token("--ink"), fontSize: 12 },
        formatter: (items) => this.tooltip(rows[items[0]?.dataIndex], colors),
      },
      series: series.map(({ key, label }, index) => ({
        id: key, name: label, type: this.block.kind, data: rows.map((row) => row[key]),
        itemStyle: { color: colors[index] },
        ...(isBar ? { barMaxWidth: 32 } : {
          connectNulls: false, showSymbol: false, symbol: "circle", symbolSize: 8,
          lineStyle: { width: 2, color: colors[index], type: strokes[index] },
        }),
      })),
    }, true);
  }

  tooltip(row, colors) {
    if (!row) return "";
    const tooltip = chartElement("div", "chat-chart-tooltip");
    tooltip.append(chartElement("strong", null, row[this.block.xKey]));
    this.block.series.forEach(({ key, label }, index) => {
      const entry = chartElement("div", "chat-chart-tooltip-entry");
      const dot = chartElement("span", "chat-chart-tooltip-dot");
      dot.style.backgroundColor = colors[index];
      entry.append(dot, chartElement("span", null, label), chartElement("b", null, row[key] === null ? "—" : numberFormat.format(row[key])));
      tooltip.append(entry);
    });
    return tooltip;
  }
}

customElements.define("chat-chart", ChatChart);
