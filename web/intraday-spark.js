export function renderIntradaySpark(spark, { width = 112, height = 36 } = {}) {
  if (!spark?.prices?.length || spark.prices.length < 2) return `<span class="spark-empty">—</span>`;
  const prices = spark.prices;
  const vwap = spark.vwap ?? [];
  const values = [...prices, ...vwap].filter((value) => typeof value === "number");
  if (values.length < 2) return `<span class="spark-empty">—</span>`;
  let min = Math.min(...values);
  let max = Math.max(...values);
  const pad = (max - min) * 0.08 || max * 0.005 || 1;
  min -= pad;
  max += pad;
  const span = max - min || 1;
  const toX = (index) => (index / (prices.length - 1)) * width;
  const toY = (value) => height - ((value - min) / span) * height;
  const pricePath = sparkPath(prices, toX, toY);
  const vwapPath = sparkPath(vwap, toX, toY);
  const prev = typeof spark.prevClose === "number" ? spark.prevClose : null;
  const prevY = prev == null ? null : toY(prev).toFixed(2);
  const payload = attr(JSON.stringify({
    prices,
    prevClose: prev,
    times: Array.isArray(spark.times) ? spark.times : [],
  }));
  return `
    <svg class="intraday-spark" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="当日分时走势" data-spark="${payload}">
      ${prevY != null ? `<line class="spark-prev" x1="0" y1="${prevY}" x2="${width}" y2="${prevY}"/>` : ""}
      ${vwapPath ? `<path class="spark-vwap" d="${vwapPath}"/>` : ""}
      <path class="spark-price" d="${pricePath}"/>
      <rect class="spark-hit" x="0" y="0" width="${width}" height="${height}" fill="transparent"/>
    </svg>`;
}

function sparkPath(values, toX, toY) {
  let path = "";
  let drawing = false;
  values.forEach((value, index) => {
    if (typeof value !== "number") {
      drawing = false;
      return;
    }
    path += `${drawing ? "L" : "M"}${toX(index).toFixed(2)},${toY(value).toFixed(2)} `;
    drawing = true;
  });
  return path.trim();
}

function attr(value) {
  return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

let sparkTip;
export function bindIntradaySparkHover() {
  if (sparkTip) return;
  sparkTip = document.createElement("div");
  sparkTip.className = "spark-tooltip";
  sparkTip.hidden = true;
  document.body.append(sparkTip);
  document.addEventListener("pointermove", (event) => {
    const svg = event.target instanceof Element ? event.target.closest(".intraday-spark") : null;
    if (!svg) {
      sparkTip.hidden = true;
      return;
    }
    const point = sparkPointAt(svg, event.clientX);
    if (!point) {
      sparkTip.hidden = true;
      return;
    }
    sparkTip.hidden = false;
    sparkTip.innerHTML = point.html;
    const left = Math.min(event.clientX + 12, window.innerWidth - sparkTip.offsetWidth - 8);
    const top = Math.max(8, event.clientY - sparkTip.offsetHeight - 10);
    sparkTip.style.left = `${left}px`;
    sparkTip.style.top = `${top}px`;
  });
  document.addEventListener("pointerdown", () => { sparkTip.hidden = true; });
}

function sparkPointAt(svg, clientX) {
  let payload;
  try { payload = JSON.parse(svg.dataset.spark || ""); } catch { return null; }
  const prices = payload.prices;
  if (!Array.isArray(prices) || prices.length < 2) return null;
  const box = svg.getBoundingClientRect();
  if (!box.width) return null;
  const ratio = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
  const index = Math.round(ratio * (prices.length - 1));
  const price = Number(prices[index]);
  if (!Number.isFinite(price)) {
    const time = formatSparkTime(payload.times?.[index]);
    return { html: `<strong>${time || "分时"}</strong><span>—</span><span class="spark-change">—</span>` };
  }
  const base = Number(payload.prevClose);
  const hasBase = Number.isFinite(base) && base > 0;
  const change = hasBase ? ((price - base) / base) * 100 : null;
  const tone = change == null ? "" : change >= 0 ? "up" : "down";
  const changeText = change == null ? "—" : `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`;
  const time = formatSparkTime(payload.times?.[index]);
  return {
    html: `<strong>${time || "分时"}</strong><span>${price.toFixed(2)}</span><span class="spark-change ${tone}">${changeText}</span>`,
  };
}

function formatSparkTime(value) {
  if (typeof value !== "string" || !value) return "";
  const match = value.match(/(\d{2}:\d{2})/);
  return match ? match[1] : value;
}