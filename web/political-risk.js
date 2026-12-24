const form = document.querySelector("#political-risk-form");
const list = document.querySelector("#political-risk-list");
const detail = document.querySelector("#political-risk-detail");
const filter = document.querySelector("#political-risk-filter");
const status = document.querySelector("#political-risk-status");
const createStatus = document.querySelector("#political-risk-create-status");
const cancel = document.querySelector("#political-risk-cancel");

let risks = [];
let selectedId = null;
let range = "1w";
let chart = null;
let chartObserver = null;
const histories = new Map();
const loadingHistory = new Set();
const busy = new Map();
const windows = { "1d": 86400000, "1w": 7 * 86400000, "1m": 30 * 86400000 };

const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const pct = value => value == null ? "—" : (value * 100).toFixed(1) + "%";
const pp = value => value == null ? "—" : (value > 0 ? "+" : "") + (value * 100).toFixed(1) + "pp";
const tone = value => value == null || value === 0 ? "" : value > 0 ? "risk-up" : "risk-down";
const time = value => value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "未知";
const compactTime = value => value ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }) : "未知";
const severityName = value => ["", "轻微", "较低", "中等", "高", "极高"][value] || "未知";
const statusName = value => ({ active: "跟踪中", paused: "已暂停", ended: "已结束" })[value] || "未知";
const originName = value => ({ user: "手动创建", chat: "研究对话", portfolio: "持仓巡检", briefing: "日报" })[value] || "";
const keyFor = (risk, period) => risk.id + ":" + period;
async function request(path = "", options = {}) {
  const response = await fetch("/api/political-risks" + path, { ...options, headers: { "Content-Type": "application/json" } });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "请求失败");
  return data;
}
function post(path, body = {}) { return request(path, { method: "POST", body: JSON.stringify(body) }); }
function source(url, label) {
  if (!url || !/^https?:\/\//i.test(url)) return "";
  return '<a target="_blank" rel="noopener noreferrer" href="' + escape(url) + '">' + escape(label) + '</a>';
}
function marketLink(risk, latest) {
  if (!risk.marketSlug) return "";
  const event = latest?.eventSlug || risk.marketSlug;
  return source("https://polymarket.com/event/" + encodeURIComponent(event) + (event !== risk.marketSlug ? "/" + encodeURIComponent(risk.marketSlug) : ""), "Polymarket ↗");
}
function shortTitle(risk) {
  if (risk.presentation?.shortTitle) return risk.presentation.shortTitle;
  const candidate = risk.originalEvent?.trim() || risk.title.split(/（|\s+\(/)[0].trim();
  return candidate.length > 36 ? candidate.slice(0, 35) + "…" : candidate;
}
function localPoints(risk) {
  const byTime = new Map();
  const key = risk.adverseOutcome === "No" ? "no" : "yes";
  for (const item of [...(risk.dailySnapshots || []), ...(risk.snapshots || [])]) {
    if (!item.error && Number.isFinite(item[key]) && Number.isFinite(Date.parse(item.at))) {
      byTime.set(Date.parse(item.at), item[key]);
    }
  }
  return [...byTime].sort((a, b) => a[0] - b[0]);
}
function referenceChange(points, days, probability, quoteAt) {
  if (probability == null || !quoteAt) return null;
  const target = Date.parse(quoteAt) - days * 86400000;
  const closest = points.reduce((best, point) => !best || Math.abs(point[0] - target) < Math.abs(best[0] - target) ? point : best, null);
  const tolerance = (days === 1 ? 2 : 12) * 3600000;
  return closest && Math.abs(closest[0] - target) <= tolerance ? probability - closest[1] : null;
}
function metrics(risk) {
  const snapshots = [...(risk.snapshots || []), ...(risk.dailySnapshots || [])];
  const latest = snapshots.find(item => !item.error);
  const key = risk.adverseOutcome === "No" ? "no" : "yes";
  const history = [...Object.keys(windows)].map(period => histories.get(keyFor(risk, period))).filter(item => item?.source === "polymarket")
    .sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0];
  const useMarket = history?.probability != null && (!latest || Date.parse(history.fetchedAt) >= Date.parse(latest.at));
  const probability = useMarket ? history.probability : latest?.[key];
  const quoteAt = useMarket ? history.fetchedAt : latest?.at;
  const points = localPoints(risk);
  for (const period of Object.keys(windows)) {
    for (const point of histories.get(keyFor(risk, period))?.points || []) {
      points.push([Date.parse(point.at), point.probability]);
    }
  }
  const dayChange = referenceChange(points, 1, probability, quoteAt) ?? (useMarket ? history.dayChange : null);
  const weekChange = referenceChange(points, 7, probability, quoteAt) ?? (useMarket ? history.weekChange : null);
  return { probability, quoteAt, dayChange, weekChange, latest, score: probability == null ? null : probability * risk.severity, useMarket };
}
function visibleRisks() {
  return risks.filter(risk => filter.value === "all" || (filter.value === "active" ? risk.status !== "ended" : risk.status === "ended"))
    .sort((a, b) => {
      if ((a.status === "ended") !== (b.status === "ended")) return a.status === "ended" ? 1 : -1;
      const left = metrics(a), right = metrics(b);
      return (right.score ?? -1) - (left.score ?? -1) || b.severity - a.severity || Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
}
function renderList() {
  const visible = visibleRisks();
  if (!visible.some(risk => risk.id === selectedId)) selectedId = visible[0]?.id ?? null;
  list.innerHTML = visible.length ? visible.map(risk => {
    const m = metrics(risk);
    return `<button class="political-risk-row" type="button" data-risk-select="${escape(risk.id)}" aria-pressed="${risk.id === selectedId}">
      <span class="political-risk-row-main"><strong title="${escape(risk.title)}">${escape(shortTitle(risk))}</strong>
        <span class="political-risk-row-meta"><span class="risk-status-dot" data-status="${escape(risk.status)}"></span>${statusName(risk.status)}<span class="political-risk-level" data-severity="${escape(risk.severity)}">影响 ${severityName(risk.severity)}</span></span></span>
      <span class="political-risk-row-numbers"><strong>${pct(m.probability)}</strong><small class="${tone(m.dayChange)}">${m.dayChange == null ? "24h —" : pp(m.dayChange)}</small></span>
    </button>`;
  }).join("") : '<p class="political-risk-list-empty">没有符合条件的风险</p>';
}
function timeline(risk) {
  const entries = risk.presentation?.milestones || [];
  if (!entries.length) return '<p class="political-risk-muted">暂无结构化进程节点，点击「更新研判」补充。</p>';
  return `<ol class="risk-timeline">${entries.map(item => `<li data-milestone-status="${escape(item.status)}">
    <span class="risk-milestone-mark" aria-hidden="true">${item.status === "completed" ? "✓" : ""}</span>
    <div><div class="risk-milestone-head"><strong>${escape(item.title)}</strong><span>${({ completed: "已完成", current: "当前阶段", upcoming: "待发生", uncertain: "待确认" })[item.status] || "待确认"}</span></div>
    ${item.date ? `<time>${escape(item.date)}</time>` : ""}${item.note ? `<p>${escape(item.note)}</p>` : ""}
    ${source(item.sourceUrl, "来源")}</div></li>`).join("")}</ol>`;
}
function assets(risk) {
  const rows = risk.presentation?.assetImpacts || [];
  if (!rows.length) {
    const targets = risk.affectedAssets || [];
    return `<p class="political-risk-muted">影响方向待结构化研判。</p>${targets.length ? `<div class="risk-asset-tags">${targets.map(asset => `<span>${escape(asset)}</span>`).join("")}</div>` : ""}`;
  }
  return `<div class="risk-table-scroll"><table class="risk-asset-table"><thead><tr><th>资产 / 行业</th><th>潜在影响</th><th>原因</th></tr></thead><tbody>${rows.map(item => `<tr><th scope="row">${escape(item.asset)}</th><td><span class="risk-direction" data-direction="${escape(item.direction)}">${({ negative: "利空", positive: "利好", mixed: "混合", uncertain: "待确认" })[item.direction] || "待确认"}</span></td><td>${escape(item.reason)}</td></tr>`).join("")}</tbody></table></div>`;
}
function riskSummary(risk) {
  if (risk.lastCheckedAt && risk.narrative) {
    if (risk.presentation?.summary && Date.parse(risk.presentationUpdatedAt) >= Date.parse(risk.lastCheckedAt)) return risk.presentation.summary;
    return risk.narrative;
  }
  return risk.presentation?.summary || risk.initialAssessment || risk.narrative || "等待首次研判";
}
function historyTable(risk) {
  const history = (risk.dailySnapshots || risk.snapshots || []).slice(0, 30);
  if (!history.length) return "";
  return `<details class="risk-disclosure"><summary>本地每日报价</summary><div class="risk-table-scroll"><table><thead><tr><th>采集时间（本地）</th><th>Yes</th><th>No</th><th>状态</th></tr></thead><tbody>${history.map(item => `<tr><td>${escape(time(item.at))}</td><td>${pct(item.yes)}</td><td>${pct(item.no)}</td><td>${item.error ? "获取失败" : item.closed ? "已关闭" : "交易中"}</td></tr>`).join("")}</tbody></table></div></details>`;
}
function renderDetail() {
  chartObserver?.disconnect();
  chartObserver = null;
  chart?.dispose();
  chart = null;
  const risk = risks.find(item => item.id === selectedId);
  if (!risk) {
    detail.innerHTML = '<div class="political-risk-empty"><h2>暂无可查看的风险</h2><p>新建风险后，Agent 会调查政治进展、预测市场和投资影响。</p></div>';
    return;
  }
  const m = metrics(risk);
  const latest = m.latest;
  const newest = risk.snapshots?.[0];
  const recent = risk.research?.[0];
  const pending = busy.get(risk.id);
  const completed = risk.presentation?.milestones || [];
  const next = completed.find(item => item.status === "current") || completed.find(item => item.status === "upcoming");
  const history = histories.get(keyFor(risk, range));
  const loading = loadingHistory.has(keyFor(risk, range));
  let historyNote = loading ? "正在获取 Polymarket 历史价格…" : history?.source === "polymarket" ? "Polymarket 历史价格 · 本地报价补充" : history?.error ? "本地报价 · " + history.error : "本地报价";
  if (!risk.marketSlug) historyNote = "尚未关联预测市场";
  const open = new Set([...detail.querySelectorAll("details[open][data-disclosure]")].map(item => item.dataset.disclosure));
  detail.innerHTML = `<article class="political-risk-card" data-risk-id="${escape(risk.id)}">
    <header class="risk-detail-header">
      <div class="risk-detail-title"><h2 title="${escape(risk.title)}">${escape(shortTitle(risk))}</h2>
        <p><span class="risk-status-dot" data-status="${escape(risk.status)}"></span>${statusName(risk.status)} · ${escape(originName(risk.origin))} · ${risk.lastCheckedAt ? "研判 " + escape(compactTime(risk.lastCheckedAt)) : "等待首次检查"}</p></div>
      <div class="risk-top-actions">
        ${risk.status === "active" ? `<button type="button" class="secondary-action risk-primary-action" data-risk-action="check" ${pending ? "disabled" : ""}>${pending === "check" ? "研判中…" : "更新研判"}</button>` : ""}
        <details class="risk-more-menu"><summary aria-label="更多风险操作">···</summary><div>
          ${risk.marketSlug ? `<button type="button" data-risk-action="refresh" ${pending ? "disabled" : ""}>${pending === "refresh" ? "刷新中…" : "刷新报价"}</button>` : '<button type="button" data-risk-action="bind">关联预测市场</button>'}
          ${marketLink(risk, latest)}
          ${risk.status !== "ended" ? `<button type="button" class="risk-up" data-risk-action="end" ${pending ? "disabled" : ""}>结束跟踪</button>` : ""}
        </div></details>
      </div>
    </header>
    <section class="risk-probability-panel" aria-label="预测市场概率">
      <div class="risk-probability-header">
        <div><span class="risk-metric-label">不利结果隐含概率${risk.adverseOutcome ? " · " + escape(risk.adverseOutcome) : ""}</span>
          <div class="risk-big-number">${pct(m.probability)}</div>
          <div class="risk-deltas" title="优先按对应历史概率计算，历史参考点不足时使用 Polymarket 提供的变化"><span>24h <b class="${tone(m.dayChange)}">${pp(m.dayChange)}</b></span><span>7d <b class="${tone(m.weekChange)}">${pp(m.weekChange)}</b></span></div></div>
        <div class="risk-score"><span class="risk-metric-label">预期风险指数</span><strong>${m.score == null ? "—" : m.score.toFixed(2)} <small>/ 5</small></strong>
          <span class="political-risk-level" data-severity="${escape(risk.severity)}">影响 ${severityName(risk.severity)} · ${escape(risk.severity)}/5</span>
          <span class="risk-score-formula">概率 × 影响程度</span></div>
      </div>
      <div class="risk-chart-toolbar"><span>概率走势</span><div class="risk-range-buttons" aria-label="历史概率时间范围">${Object.keys(windows).map(period => `<button type="button" data-risk-range="${period}" aria-pressed="${period === range}">${({ "1d": "24h", "1w": "7d", "1m": "30d" })[period]}</button>`).join("")}</div></div>
      <div id="risk-probability-chart" class="risk-probability-chart" role="img" aria-label="不利结果隐含概率曲线"></div>
      <p class="risk-chart-meta">${escape(historyNote)}${m.quoteAt ? " · 最新 " + escape(compactTime(m.quoteAt)) : ""}</p>
      ${newest?.error && !m.useMarket ? `<p class="political-risk-error">最新报价获取失败 · ${escape(newest.error)}</p>` : ""}
    </section>
    <section class="risk-latest"><div class="risk-section-head"><h3>最新研判</h3>${source(risk.sourceUrl, "事件来源")}</div>
      <p>${escape(riskSummary(risk))}</p>
      ${next ? `<div class="risk-next"><span>当前关注</span><strong>${escape(next.title)}</strong>${next.date ? `<span>${escape(next.date)}</span>` : ""}</div>` : ""}
      ${recent?.error ? `<p class="political-risk-error">最近检查失败 · ${escape(recent.error)}</p>` : ""}
    </section>
    <div class="risk-investment-grid">
      <section class="risk-section"><div class="risk-section-head"><h3>政治进程</h3></div>${timeline(risk)}</section>
      <section class="risk-section"><div class="risk-section-head"><h3>资产影响</h3></div>${assets(risk)}</section>
    </div>
    <section class="risk-section risk-market-context"><div class="risk-section-head"><h3>市场口径</h3>${marketLink(risk, latest)}</div>
      <p>${escape(risk.presentation?.marketRelationship || "预测市场概率对应其结算条件，结合具体政治事件与投资影响判断。")}</p>
      ${latest ? `<p class="political-risk-note">${escape(latest.question)}${latest.endDate ? " · 截止 " + escape(time(latest.endDate)) : ""} · 流动性 ${latest.liquidity == null ? "未知" : "$" + Number(latest.liquidity).toLocaleString("en-US", { maximumFractionDigits: 0 })} · ${escape(latest.resolution || (latest.closed ? "已关闭" : "交易中"))}</p>` : ""}
      ${latest?.rules ? `<details class="risk-disclosure" data-disclosure="rules" ${open.has("rules") ? "open" : ""}><summary>预测市场结算规则</summary><p>${escape(latest.rules)}</p></details>` : ""}
    </section>
    <details class="risk-disclosure risk-research-detail" data-disclosure="research" ${open.has("research") ? "open" : ""}><summary>完整研究依据</summary><h3>${escape(risk.title)}</h3><p>${escape(risk.question)}</p><h3>影响路径</h3><p>${escape(risk.impact)}</p>${risk.initialAssessment ? `<h3>初始研判</h3><p>${escape(risk.initialAssessment)}</p>` : ""}</details>
    ${risk.signals?.length ? `<details class="risk-disclosure" data-disclosure="signals" ${open.has("signals") ? "open" : ""}><summary>历史变化 · ${risk.signals.length} 条</summary><ul class="political-risk-signals">${risk.signals.map(item => `<li><time>${escape(compactTime(item.detectedAt))}</time><p>${escape(item.summary)}</p>${(item.sources || []).map(item => source(item.url, item.title)).join(" · ")}</li>`).join("")}</ul></details>` : ""}
    ${historyTable(risk)}
    <form class="political-risk-bind" hidden><label>市场 slug 或链接<input name="marketSlug" required></label><label>不利结果<select name="adverseOutcome"><option>Yes</option><option>No</option></select></label><button class="secondary-action">保存</button></form>
  </article>`;
  renderChart(risk, history, loading);
}
function chartPalette() {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const muted = styles.getPropertyValue("--muted").trim();
  const line = styles.getPropertyValue("--soft-line").trim();
  if (root.dataset.moyu === "on") {
    const dark = root.dataset.theme === "dark";
    return { muted, line, lineColor: dark ? "#f4f4f1" : "#161616", areaOpacity: 0.08 };
  }
  return { muted, line, lineColor: styles.getPropertyValue("--amber").trim(), areaOpacity: 0.07 };
}
function renderChart(risk, history, loading) {
  const container = document.querySelector("#risk-probability-chart");
  if (!container) return;
  const cutoff = Date.now() - windows[range];
  const points = new Map(localPoints(risk).filter(point => point[0] >= cutoff));
  for (const item of history?.points || []) {
    const at = Date.parse(item.at);
    if (Number.isFinite(at) && at >= cutoff && Number.isFinite(item.probability)) points.set(at, item.probability);
  }
  const data = [...points].sort((a, b) => a[0] - b[0]).map(([at, value]) => [at, value * 100]);
  if (data.length < 2 || !window.echarts || container.clientWidth === 0) {
    container.innerHTML = `<div class="risk-chart-empty">${loading ? "正在读取历史概率" : data.length === 1 ? "目前仅有一个概率记录" : "暂无此时间范围的概率数据"}</div>`;
    return;
  }
  const colors = chartPalette();
  chart = window.echarts.init(container);
  chart.setOption({
    animation: false,
    grid: { left: 47, right: 14, top: 12, bottom: 30 },
    tooltip: { trigger: "axis", confine: true, formatter: params => {
      const value = params[0]?.value;
      return value ? escape(time(value[0])) + "<br>不利结果 " + Number(value[1]).toFixed(1) + "%" : "";
    } },
    xAxis: { type: "time", boundaryGap: false, axisLine: { lineStyle: { color: colors.line } }, axisLabel: { color: colors.muted, hideOverlap: true, formatter: value => new Date(value).toLocaleString("zh-CN", range === "1d" ? { hour: "2-digit", minute: "2-digit", hour12: false } : { month: "numeric", day: "numeric" }) }, splitLine: { show: false } },
    yAxis: { type: "value", min: 0, max: 100, interval: 25, axisLabel: { color: colors.muted, formatter: "{value}%" }, splitLine: { lineStyle: { color: colors.line } } },
    series: [{ type: "line", data, showSymbol: false, symbolSize: 5, lineStyle: { color: colors.lineColor, width: 2 }, itemStyle: { color: colors.lineColor }, areaStyle: { color: colors.lineColor, opacity: colors.areaOpacity } }],
  }, { notMerge: true });
  if (typeof ResizeObserver !== "undefined") {
    chartObserver = new ResizeObserver(() => chart?.resize());
    chartObserver.observe(container);
  }
}
function render() { renderList(); renderDetail(); }
async function ensureHistory(force = false) {
  const risk = risks.find(item => item.id === selectedId);
  if (!risk?.marketSlug) return;
  const currentRange = range;
  const key = keyFor(risk, currentRange);
  const previous = histories.get(key);
  if (loadingHistory.has(key) || (!force && previous && Date.now() - Date.parse(previous.fetchedAt) < 10 * 60_000)) return;
  loadingHistory.add(key);
  renderDetail();
  try {
    histories.set(key, await request("/" + encodeURIComponent(risk.id) + "/history?range=" + currentRange));
  } catch (error) {
    histories.set(key, { points: [], source: "local", error: error.message, fetchedAt: new Date().toISOString() });
  } finally {
    loadingHistory.delete(key);
    if (selectedId === risk.id && range === currentRange) render();
    else renderList();
  }
}
export async function loadPoliticalRisks(preferredId) {
  try {
    risks = await request();
    if (preferredId) selectedId = preferredId;
    if (preferredId && !visibleRisks().some(risk => risk.id === preferredId)) filter.value = "all";
    render();
    status.textContent = `${risks.filter(item => item.status === "active").length} 项跟踪中 · 报价每小时更新 · 政治进程每日检查`;
    void ensureHistory();
  } catch (error) { status.textContent = error.message; }
}
document.querySelector("#political-risk-new").addEventListener("click", () => {
  form.hidden = false;
  form.elements.event.focus();
});
cancel.addEventListener("click", () => { form.hidden = true; });
filter.addEventListener("change", () => { render(); void ensureHistory(); });
list.addEventListener("click", event => {
  const row = event.target.closest("[data-risk-select]");
  if (!row || row.dataset.riskSelect === selectedId) return;
  selectedId = row.dataset.riskSelect;
  range = "1w";
  render();
  void ensureHistory();
});
async function streamCreate(text) {
  const response = await fetch("/api/political-risks", {
    method: "POST", headers: { Accept: "text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({ event: text }),
  });
  if (!response.ok) throw new Error((await response.json()).error || "创建失败");
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", result;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const type = block.match(/^event: (.+)$/m)?.[1];
        const data = block.match(/^data: (.+)$/m)?.[1];
        if (!type || !data) continue;
        const payload = JSON.parse(data);
        if (type === "progress") createStatus.textContent = payload.text;
        if (type === "done") result = payload;
        if (type === "error") throw new Error(payload.message || "创建失败");
      }
      if (done) break;
    }
    if (!result) throw new Error("风险创建未完成，请重试");
    return result;
  } finally { reader.releaseLock(); }
}
form.addEventListener("submit", async event => {
  event.preventDefault();
  const button = form.querySelector('[type="submit"]');
  const input = form.elements.event;
  const text = input.value.trim();
  if (!text || button.disabled) return;
  button.disabled = true; cancel.disabled = true; input.disabled = true;
  form.setAttribute("aria-busy", "true");
  button.textContent = "Agent 研判中…";
  createStatus.textContent = "正在准备研究 Agent…";
  try {
    const result = await streamCreate(text);
    form.reset(); form.hidden = true; createStatus.textContent = "";
    filter.value = "active"; range = "1w";
    await loadPoliticalRisks(result.risk?.id);
    status.textContent = result.created ? "风险已创建，自动跟踪已启动。" : result.linked ? "已为现有风险关联预测市场。" : "该风险已存在。";
  } catch (error) { createStatus.textContent = error.message; }
  finally {
    button.disabled = false; cancel.disabled = false; input.disabled = false;
    form.removeAttribute("aria-busy"); button.textContent = "创建并跟踪";
  }
});
detail.addEventListener("click", async event => {
  const period = event.target.closest("[data-risk-range]");
  if (period) { range = period.dataset.riskRange; renderDetail(); void ensureHistory(); return; }
  const button = event.target.closest("[data-risk-action]");
  if (!button) return;
  const article = button.closest("[data-risk-id]");
  const id = article.dataset.riskId;
  const action = button.dataset.riskAction;
  if (action === "bind") {
    const bind = article.querySelector("form"); bind.hidden = false;
    article.querySelector(".risk-more-menu").open = false; bind.elements.marketSlug.focus(); return;
  }
  if (action === "end" && !confirm("结束此政治风险的自动跟踪？")) return;
  if (busy.has(id)) return;
  busy.set(id, action);
  renderDetail();
  try {
    const updated = await post("/" + encodeURIComponent(id) + "/" + action);
    risks = risks.map(risk => risk.id === id ? updated : risk);
    if (action === "refresh") for (const period of Object.keys(windows)) histories.delete(id + ":" + period);
    if (action === "check") status.textContent = updated.research?.[0]?.error ? "研判失败，已保留上次记录。" : "研判已更新。";
    if (action === "end" && selectedId === id) filter.value = "all";
  } catch (error) { status.textContent = error.message; }
  finally { busy.delete(id); render(); void ensureHistory(); }
});
detail.addEventListener("submit", async event => {
  if (!event.target.matches(".political-risk-bind")) return;
  event.preventDefault();
  const id = event.target.closest("[data-risk-id]").dataset.riskId;
  const button = event.target.querySelector("button");
  button.disabled = true;
  try {
    const updated = await post("/" + encodeURIComponent(id) + "/bind", Object.fromEntries(new FormData(event.target)));
    risks = risks.map(risk => risk.id === id ? updated : risk);
    render(); void ensureHistory();
  } catch (error) { status.textContent = error.message; button.disabled = false; }
});
new MutationObserver(() => {
  if (document.body.dataset.view === "political-risk" && selectedId) renderDetail();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-moyu"] });

document.addEventListener("click", event => {
  const menu = detail.querySelector(".risk-more-menu[open]");
  if (menu && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    const menu = detail.querySelector(".risk-more-menu[open]");
    if (menu) { menu.open = false; menu.querySelector("summary").focus(); }
  }
});
