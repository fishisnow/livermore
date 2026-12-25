import { loadPoliticalRisks } from "./political-risk.js";
import { disposeTrendChart, renderTrendChart, resizeTrendChart, trendActivity } from "./trend-chart.js";
import { bindIntradaySparkHover, renderIntradaySpark } from "./intraday-spark.js";
import { bindRadar, openRadar, prefetchRadar, setRadarPhoenixUrl } from "./radar.js";
import { createChatChart, refreshChatChartTheme } from "./chat-chart.js";

bindRadar((message) => showToast(message));

const taskMarkup = new WeakMap();

const state = {
  sessionId: localStorage.getItem("livermore.sessionId") || "",
  sending: false,
  chatAbort: null,
  dashboard: null,
  dashboardRequest: 0,
  positions: [],
  trends: null,
  trendSymbol: "",
  trendSource: "portfolio",
  trendRequest: null,
  trendName: "",
  trendModel: null,
  trendOptions: { showMA: true, showBands: true, showVolume: true },
  indexFundFlows: loadIndexFundFlowCache(),
  view: "chat",
  taskConfig: null,
  taskConfigDirty: false,
  selectedTask: null,
  pendingTaskRuns: new Map(),
  chats: [],
  chatQuery: "",
  switchingChat: false,
  portfolioPoll: null,
  portfolioSort: { key: null, direction: "desc" },
};

const elements = {
  messages: document.querySelector("#messages"),
  welcome: document.querySelector("#welcome"),
  composer: document.querySelector("#composer"),
  prompt: document.querySelector("#prompt"),
  send: document.querySelector("#send"),
  tasks: document.querySelector("#tasks"),
  recentRuns: document.querySelector("#recent-runs"),
  capabilities: document.querySelector("#capabilities"),
  systemStatus: document.querySelector("#system-status"),
  toolActivity: document.querySelector("#tool-activity"),
  toolLabel: document.querySelector("#tool-label"),
  dialog: document.querySelector("#run-dialog"),
  dialogTitle: document.querySelector("#dialog-title"),
  dialogMeta: document.querySelector("#dialog-meta"),
  dialogEvaluations: document.querySelector("#dialog-evaluations"),
  dialogReport: document.querySelector("#dialog-report"),
  portfolioDialog: document.querySelector("#portfolio-dialog"),
  indicesDialog: document.querySelector("#indices-dialog"),
  indicesRows: document.querySelector("#indices-rows"),
  portfolioRows: document.querySelector("#portfolio-rows"),
  portfolioEmpty: document.querySelector("#portfolio-empty"),
  positionForm: document.querySelector("#position-form"),
  capabilityDialog: document.querySelector("#capability-dialog"),
  skillLedger: document.querySelector("#skill-ledger"),
  mcpLedger: document.querySelector("#mcp-ledger"),
  mcpForm: document.querySelector("#mcp-form"),
  connectionLedger: document.querySelector("#connection-ledger"),
  toolLedger: document.querySelector("#tool-ledger"),
  toast: document.querySelector("#toast"),
  traceLink: document.querySelector("#trace-link"),
  notifications: document.querySelector("#notification-list"),
  notificationDialog: document.querySelector("#notification-dialog"),
  taskConfigDialog: document.querySelector("#task-config-dialog"),
};

// The same workspace runs in WebKit and in a browser; native integration is optional.
const nativeBridge = window.webkit?.messageHandlers?.livermore;
document.body.classList.toggle("is-desktop", Boolean(window.livermoreDesktop));
const systemAppearance = matchMedia("(prefers-color-scheme: dark)");
let appearance = localStorage.getItem("livermore.appearance") || window.livermoreInitialAppearance || "system";
function setAppearance(value) {
  appearance = ["system", "light", "dark"].includes(value) ? value : "system";
  localStorage.setItem("livermore.appearance", appearance);
  document.documentElement.dataset.theme = appearance === "system" ? (systemAppearance.matches ? "dark" : "light") : appearance;
  refreshChatChartTheme(document);
  document.querySelector("#appearance").value = appearance;
  nativeBridge?.postMessage({ type: "appearance", value: appearance });
}
systemAppearance.addEventListener("change", () => { if (appearance === "system") setAppearance("system"); });
document.querySelector("#appearance").addEventListener("change", (event) => setAppearance(event.target.value));
setAppearance(appearance);
function setMoyu(enabled) {
  document.documentElement.dataset.moyu = enabled ? "on" : "off";
  localStorage.setItem("livermore.moyu", enabled ? "on" : "off");
  const button = document.querySelector("#moyu-mode");
  button.setAttribute("aria-pressed", String(enabled));
  if (state.view === "charts" && chartState.industryPanorama?.success) renderIndustryPanoramaPanel();
  if (state.trendModel) paintTrendChart();
}
document.querySelector("#moyu-mode").addEventListener("click", () => setMoyu(document.documentElement.dataset.moyu !== "on"));
setMoyu(localStorage.getItem("livermore.moyu") === "on");
document.documentElement.dataset.sidebar = localStorage.getItem("livermore.sidebar") || "expanded";
document.body.dataset.inspector = localStorage.getItem("livermore.inspector") || "auto";
const compactWindow = matchMedia("(max-width: 1180px)");
function syncInspector() {
  const mode = document.body.dataset.inspector;
  document.querySelector("#toggle-inspector").setAttribute("aria-expanded", String(mode === "open" || (mode === "auto" && !compactWindow.matches)));
}
function toggleInspector() {
  // Read layout instead of a cached ARIA value: resize events can arrive after a click.
  const open = document.querySelector(".task-rail").getClientRects().length > 0;
  document.body.dataset.inspector = open ? "closed" : "open";
  localStorage.setItem("livermore.inspector", document.body.dataset.inspector);
  syncInspector();
}
function toggleSidebar() {
  const next = document.documentElement.dataset.sidebar === "collapsed" ? "expanded" : "collapsed";
  document.documentElement.dataset.sidebar = next;
  localStorage.setItem("livermore.sidebar", next);
  closeHistoryMenu();
}
compactWindow.addEventListener("change", syncInspector);
syncInspector();
document.querySelector("#toggle-sidebar").addEventListener("click", toggleSidebar);
document.querySelector("#sidebar-collapse").addEventListener("click", toggleSidebar);
document.querySelector("#toggle-inspector").addEventListener("click", toggleInspector);
document.querySelector(".conversation").addEventListener("pointerdown", () => {
  if (compactWindow.matches && document.body.dataset.inspector === "open") toggleInspector();
});
document.querySelector("#native-settings").addEventListener("click", () => nativeBridge?.postMessage({ type: "settings" }));
const views = {
  chat: ["研究对话", "与你的本地投资 Agent 一起研究"],
  portfolio: ["我的持仓", "持仓维护 · 风险监测 · 投研跟踪"],
  indices: ["指数大盘", ""],
  tasks: ["定时任务", "选择任务后，只显示该任务的运行记录"],
  charts: ["图表", "行情宽度与情绪指标"],
  capabilities: ["研究能力", "已安装的 Skills、MCP 与数据连接"],
  "political-risk": ["政治风险预警", "政治事件与预测市场"],
  radar: ["雷达", "确认后才跟踪。没有变化就不打扰。"],
};
const chartState = { fearGreed: null, fearGreedRange: 366, equityBond: null, equityIndex: "881001.WI", equityPe: "fed", equityRange: 366 * 5, nationalTeam: null, nationalRange: 21, riseFall: null, industryPanorama: null, expandedChart: null };
const INDUSTRY_PANORAMA_GROUPS = [
  { sector: "科技", industries: ["半导体", "消费电子", "光学光电子", "通信设备", "IT服务", "软件开发", "计算机设备", "自动化设备", "其他电子", "元件", "文化传媒", "影视院线", "游戏", "通信服务", "通用设备", "专用设备", "电机", "工程机械", "轨交设备"] },
  { sector: "医药", industries: ["化学制药", "生物制品", "中药", "医疗器械", "医疗服务", "医药商业"] },
  { sector: "消费", industries: ["白酒", "饮料制造", "食品加工制造", "白色家电", "黑色家电", "小家电", "厨卫电器", "服装家纺", "纺织制造", "家居用品", "包装印刷", "造纸", "种植业与林业", "农产品加工", "养殖业", "旅游及酒店", "零售", "互联网电商", "贸易", "教育", "美容护理", "其他社会服务", "综合"] },
  { sector: "汽车", industries: ["汽车整车", "汽车零部件", "汽车服务及其他"] },
  { sector: "新能源", industries: ["电池", "风电设备", "光伏设备", "其他电源设备"] },
  { sector: "军工", industries: ["军工电子", "军工装备"] },
  { sector: "原材料", industries: ["化学原料", "化学制品", "化学纤维", "农化制品", "塑料制品", "橡胶制品", "石油加工贸易", "油气开采及服务", "工业金属", "小金属", "贵金属", "能源金属", "非金属材料", "建筑材料", "钢铁", "煤炭开采加工", "金属新材料", "电子化学品"] },
  { sector: "公用事业和基建", industries: ["电力", "燃气", "环保设备", "环境治理", "建筑装饰", "房地产", "电网设备"] },
  { sector: "金融", industries: ["银行", "证券", "保险", "多元金融"] },
  { sector: "交运物流", industries: ["港口航运", "公路铁路运输", "机场航运", "物流"] },
];
const INDUSTRY_PANORAMA_EXTERNAL = "https://8.138.161.7/zh/market/industry";
const EQUITY_BOND_CHOICES = [
  ["881001.WI", "万得全A"],
  ["000906.SH", "中证800"],
  ["000300.SH", "沪深300"],
  ["000905.SH", "中证500"],
  ["000852.SH", "中证1000"],
  ["000016.SH", "上证50"],
];
const EQUITY_BOND_METHODS = [["fed", "FED"], ["gxl", "股息率"]];
// Reuse the existing functional panels without modal nesting or duplicate controls.
const workspacePanels = {
  portfolio: elements.portfolioDialog,
  indices: elements.indicesDialog,
  capabilities: elements.capabilityDialog,
};
for (const panel of Object.values(workspacePanels)) {
  panel.classList.add("workspace-panel");
  panel.tabIndex = -1;
  document.querySelector(".workspace").append(panel);
}
async function setView(view, { refresh = false } = {}) {
  if (!views[view]) return;
  state.view = view;
  document.body.dataset.view = view;
  if (view !== "chat") closeHistoryMenu();
  document.querySelector("#view-title").textContent = views[view][0];
  document.querySelector("#view-subtitle").textContent = views[view][1];
  document.querySelectorAll("[data-view-target]").forEach((button) => {
    const selected = button.dataset.viewTarget === view;
    button.classList.toggle("selected", selected);
    if (selected) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  for (const [name, panel] of Object.entries(workspacePanels)) {
    if (view === name && !panel.open) { panel.show(); panel.focus({ preventScroll: true }); }
    else if (view !== name && panel.open) panel.close();
  }
  if (view === "portfolio") {
    if (!document.querySelector("#position-purchased-at").value) document.querySelector("#position-purchased-at").value = toDateTimeLocal(new Date());
    await loadPortfolio();
    startPortfolioPoll();
  } else {
    stopPortfolioPoll();
  }
  if (view === "indices") await loadMarketIndices();
  else if (view === "capabilities") await loadCapabilities(refresh);
  else if (view === "charts") await loadCharts();
  else if (view === "radar") await openRadar();
  else if (view === "political-risk") await loadPoliticalRisks();
  if (view !== "charts" && chartState.expandedChart) {
    chartState.expandedChart = null;
    const backdrop = document.querySelector("#chart-expand-backdrop");
    if (backdrop) backdrop.hidden = true;
  }
}
document.querySelectorAll("[data-view-target]").forEach((button) => button.addEventListener("click", () => setView(button.dataset.viewTarget)));
document.querySelector("#chart-expand-backdrop").addEventListener("click", () => {
  if (chartState.expandedChart) toggleChartExpand(chartState.expandedChart);
});
document.querySelector("#chart-grid").addEventListener("click", (event) => {
  const expand = event.target.closest("[data-chart-expand]");
  if (expand) { toggleChartExpand(expand.closest(".chart-panel")?.id); return; }
  if (event.target.closest("[data-refresh-charts]")) { loadCharts(); return; }
  const fear = event.target.closest("[data-fear-range]");
  if (fear && chartState.fearGreed) {
    chartState.fearGreedRange = Number(fear.dataset.fearRange);
    renderFearGreedPanel();
    return;
  }
  const flow = event.target.closest("[data-flow-range]");
  if (flow && chartState.nationalTeam) {
    chartState.nationalRange = Number(flow.dataset.flowRange);
    renderNationalTeamPanel();
    return;
  }
  const equityRange = event.target.closest("[data-equity-range]");
  if (equityRange && chartState.equityBond) {
    chartState.equityRange = Number(equityRange.dataset.equityRange);
    renderEquityBondPanel();
    return;
  }
  const equityIndex = event.target.closest("[data-equity-index]");
  if (equityIndex && equityIndex.dataset.equityIndex !== chartState.equityIndex) {
    chartState.equityIndex = equityIndex.dataset.equityIndex;
    loadEquityBondChart();
    return;
  }
  const equityMethod = event.target.closest("[data-equity-pe]");
  if (equityMethod && equityMethod.dataset.equityPe !== chartState.equityPe) {
    chartState.equityPe = equityMethod.dataset.equityPe;
    loadEquityBondChart();
  }
});
function chartGridScroller() {
  return document.querySelector(".charts-page");
}

const CHART_DRAG_THRESHOLD = 6;

function startChartDrag(event) {
  if (chartDrag || chartResize || event.button !== 0) return;
  const panel = event.target.closest(".chart-panel");
  if (!panel || panel.classList.contains("expanded")) return;
  const onHandle = event.target.closest("[data-chart-drag]");
  const onHead = event.target.closest(".chart-panel-head");
  if (!onHandle && !onHead) return;
  if (event.target.closest("[data-chart-resize],[data-chart-expand]")) return;
  if (!onHandle && event.target.closest("button,a,input,select,textarea,.chart-ranges,[data-equity-index],[data-equity-pe],[data-fear-range],[data-flow-range],[data-equity-range]")) return;
  const grid = document.querySelector("#chart-grid");
  const gridRect = grid.getBoundingClientRect();
  const scroller = chartGridScroller();
  const scrollLeft = scroller?.scrollLeft ?? 0;
  const scrollTop = scroller?.scrollTop ?? 0;
  const left = Number.parseInt(panel.style.left, 10) || 0;
  const top = Number.parseInt(panel.style.top, 10) || 0;
  chartDrag = {
    panel,
    pointerId: event.pointerId,
    originX: event.clientX,
    originY: event.clientY,
    offsetX: event.clientX - gridRect.left + scrollLeft - left,
    offsetY: event.clientY - gridRect.top + scrollTop - top,
    moved: false,
  };
  panel.setPointerCapture?.(event.pointerId);
  document.addEventListener("pointermove", moveChartDrag);
  document.addEventListener("pointerup", endChartDrag);
  document.addEventListener("pointercancel", endChartDrag);
}

function moveChartDrag(event) {
  if (!chartDrag || (event.pointerId != null && chartDrag.pointerId !== event.pointerId)) return;
  if (!chartDrag.moved) {
    const dx = event.clientX - chartDrag.originX;
    const dy = event.clientY - chartDrag.originY;
    if (dx * dx + dy * dy < CHART_DRAG_THRESHOLD * CHART_DRAG_THRESHOLD) return;
    chartDrag.moved = true;
    chartDrag.panel.classList.add("dragging");
    document.body.classList.add("chart-dragging");
  }
  event.preventDefault();
  const grid = document.querySelector("#chart-grid");
  const gridRect = grid.getBoundingClientRect();
  const scroller = chartGridScroller();
  const scrollLeft = scroller?.scrollLeft ?? 0;
  const scrollTop = scroller?.scrollTop ?? 0;
  const x = snapChartCoord(event.clientX - gridRect.left + scrollLeft - chartDrag.offsetX);
  const y = snapChartCoord(event.clientY - gridRect.top + scrollTop - chartDrag.offsetY);
  const clamped = clampChartPanelPosition(chartDrag.panel, x, y, { snap: true });
  chartDrag.panel.style.left = `${clamped.x}px`;
  chartDrag.panel.style.top = `${clamped.y}px`;
  const anchorId = chartDrag.panel.id;
  cancelAnimationFrame(chartDragResolveFrame);
  chartDragResolveFrame = requestAnimationFrame(() => resolveChartLayout(anchorId));
}

function endChartDrag(event) {
  if (!chartDrag) return;
  if (event?.pointerId != null && chartDrag.pointerId !== event.pointerId) return;
  const panel = chartDrag.panel;
  const moved = chartDrag.moved;
  cancelAnimationFrame(chartDragResolveFrame);
  panel.classList.remove("dragging");
  document.body.classList.remove("chart-dragging");
  try { panel.releasePointerCapture?.(chartDrag.pointerId); } catch {}
  chartDrag = null;
  document.removeEventListener("pointermove", moveChartDrag);
  document.removeEventListener("pointerup", endChartDrag);
  document.removeEventListener("pointercancel", endChartDrag);
  if (!moved) return;
  const snapped = clampChartPanelPosition(
    panel,
    Number.parseInt(panel.style.left, 10) || 0,
    Number.parseInt(panel.style.top, 10) || 0,
    { snap: true },
  );
  panel.style.left = `${snapped.x}px`;
  panel.style.top = `${snapped.y}px`;
  resolveChartLayout(panel.id);
  enforceMinimumChartGaps(panel.id);
  clampAllChartPanelsInBounds({ snap: false });
  enforceMinimumChartGaps(panel.id);
}

document.querySelector("#chart-grid").addEventListener("pointerdown", startChartDrag);
document.querySelector("#chart-grid").addEventListener("pointerdown", startChartResize);
document.querySelector("#chart-organize")?.addEventListener("click", () => compactChartPanels(true));
let chartBoundsFrame = 0;
window.addEventListener("resize", () => {
  if (state.view !== "charts") return;
  cancelAnimationFrame(chartBoundsFrame);
  chartBoundsFrame = requestAnimationFrame(() => {
    if (state.view !== "charts") return;
    repairChartLayout();
  });
});
document.querySelector("#chart-grid").addEventListener("pointermove", (event) => {
  if (chartResize) return;
  if (event.target.closest(".equity-chart")) { showFearGreedCursor(null); showFlowCursor(null); moveEquityCursor(event); return; }
  if (event.target.closest(".fear-chart")) { showEquityCursor(null); showFlowCursor(null); moveFearGreedCursor(event); return; }
  if (event.target.closest(".flow-chart")) { showEquityCursor(null); showFearGreedCursor(null); moveFlowCursor(event); return; }
  showEquityCursor(null);
  showFearGreedCursor(null);
  showFlowCursor(null);
});
document.querySelector("#chart-grid").addEventListener("pointerleave", () => {
  if (chartResize) return;
  showEquityCursor(null);
  showFearGreedCursor(null);
  showFlowCursor(null);
});
function newConversation() {
  if (state.sending || state.switchingChat) { showToast("请等待当前对话操作完成后再开始新对话"); return; }
  state.sessionId = "";
  localStorage.removeItem("livermore.sessionId");
  elements.messages.replaceChildren(elements.welcome);
  elements.welcome.hidden = false;
  elements.prompt.value = ""; autoSize();
  document.querySelector("#chat-session-title").textContent = "研究会话";
  loadChatHistory();
  setView("chat");
  elements.prompt.focus();
}
window.livermoreUI = { setAppearance, setView, toggleSidebar, toggleInspector, newConversation, openNotification, notificationStatus, openTaskConfig, openChat, openNewTaskConfig };
nativeBridge?.postMessage({ type: "notification-status" });
document.addEventListener("keydown", (event) => {
  if (event.metaKey && !event.altKey && !event.shiftKey) {
    if (event.key.toLowerCase() === "n") { event.preventDefault(); newConversation(); }
    const view = ["chat", "portfolio", "tasks", "capabilities", "radar", "political-risk"][Number(event.key) - 1];
    if (view) { event.preventDefault(); setView(view); }
  }
  if (event.key === "Escape" && historyMenuId) { event.preventDefault(); closeHistoryMenu(); return; }
  if (event.key === "Escape" && !document.querySelector("#appearance-menu").hidden) { event.preventDefault(); document.querySelector("#appearance-menu").hidden = true; document.querySelector("#appearance-button").setAttribute("aria-expanded", "false"); return; }
  if (event.key === "Escape" && chartState.expandedChart && !document.querySelector("dialog[open]")) { event.preventDefault(); toggleChartExpand(chartState.expandedChart); return; }
  if (event.key === "Escape" && state.view === "chat" && compactWindow.matches && document.body.dataset.inspector === "open" && !elements.dialog.open) toggleInspector();
});

document.querySelector("#clock").textContent = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
}).format(new Date());

elements.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.sending) return;
  sendMessage(elements.prompt.value);
});
elements.send.addEventListener("click", (event) => {
  if (!state.sending) return;
  event.preventDefault();
  interruptChat();
});

elements.prompt.addEventListener("input", autoSize);
elements.prompt.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    elements.composer.requestSubmit();
  }
});

document.querySelectorAll("[data-prompt]").forEach((button) => {
  button.addEventListener("click", () => sendMessage(button.dataset.prompt));
});

document.querySelector("#new-session").addEventListener("click", newConversation);
document.querySelector("#sidebar-new").addEventListener("click", newConversation);

document.querySelector("#refresh").addEventListener("click", loadDashboard);
document.querySelector("#refresh-tasks").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await loadDashboard(); } finally { button.disabled = false; }
});
document.querySelector("#new-research-task").addEventListener("click", openNewTaskConfig);
elements.tasks.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.runTask) { void runTask(button.dataset.runTask); return; }
  if (button.dataset.editTask) { void openTaskConfig(button.dataset.editTask); return; }
  if (!button.dataset.selectTask) return;
  state.selectedTask = state.selectedTask === button.dataset.selectTask ? null : button.dataset.selectTask;
  renderDashboard(state.dashboard);
  if (state.selectedTask && matchMedia("(max-width: 1030px)").matches) {
    document.querySelector("#task-history").scrollIntoView({ block: "nearest" });
  }
});
elements.recentRuns.addEventListener("click", (event) => {
  const button = event.target.closest("[data-run-id]");
  if (button) void openRun(button.dataset.runId);
});
document.querySelector("#delete-custom-task").addEventListener("click", deleteCustomTask);
document.querySelector("#more-chats").addEventListener("click", () => loadChatHistory(true));
document.querySelector("#history-search-toggle").addEventListener("click", () => {
  const box = document.querySelector("#history-search");
  box.hidden = !box.hidden;
  document.querySelector("#history-search-toggle").setAttribute("aria-expanded", String(!box.hidden));
  if (box.hidden) {
    state.chatQuery = "";
    document.querySelector("#history-query").value = "";
    renderChatHistory();
  } else document.querySelector("#history-query").focus();
});
document.querySelector("#history-query").addEventListener("input", (event) => {
  state.chatQuery = event.target.value;
  renderChatHistory();
});
document.querySelector("#appearance-button").addEventListener("click", (event) => {
  event.stopPropagation();
  const menu = document.querySelector("#appearance-menu");
  menu.hidden = !menu.hidden;
  document.querySelector("#appearance-button").setAttribute("aria-expanded", String(!menu.hidden));
  const value = document.querySelector("#appearance").value;
  menu.querySelectorAll("[data-appearance]").forEach((button) => button.setAttribute("aria-checked", String(button.dataset.appearance === value)));
});
document.querySelector("#appearance-menu").addEventListener("click", (event) => {
  const button = event.target.closest("[data-appearance]");
  if (!button) return;
  const select = document.querySelector("#appearance");
  select.value = button.dataset.appearance;
  select.dispatchEvent(new Event("change"));
  document.querySelector("#appearance-menu").hidden = true;
  document.querySelector("#appearance-button").setAttribute("aria-expanded", "false");
});
document.querySelector("#chat-history-list").addEventListener("click", (event) => {
  const more = event.target.closest("[data-chat-menu]");
  if (more) {
    event.stopPropagation();
    if (historyMenuId === more.dataset.chatMenu) closeHistoryMenu();
    else openHistoryMenu(more);
    return;
  }
  closeHistoryMenu();
  const open = event.target.closest("[data-chat-id]");
  if (open) openChat(open.dataset.chatId);
});
document.querySelector("#history-delete").addEventListener("click", () => {
  const id = historyMenuId;
  closeHistoryMenu();
  if (id) deleteChat(id);
});
document.querySelector(".chat-history").addEventListener("scroll", closeHistoryMenu, { passive: true });
document.addEventListener("click", (event) => {
  if (!event.target.closest("#history-menu") && !event.target.closest("[data-chat-menu]")) closeHistoryMenu();
  if (!event.target.closest("#appearance-menu") && event.target.id !== "appearance-button" && !event.target.closest("#appearance-button")) {
    document.querySelector("#appearance-menu").hidden = true;
    document.querySelector("#appearance-button").setAttribute("aria-expanded", "false");
  }
});
document.querySelector("#notification-permission").addEventListener("click", () => nativeBridge?.postMessage({ type: "notification-permission" }));
document.querySelector("#close-notification").addEventListener("click", () => elements.notificationDialog.close());
document.querySelector("#task-config-form").addEventListener("submit", saveTaskConfig);
document.querySelector("#task-config-form").addEventListener("input", () => { state.taskConfigDirty = true; });
document.querySelector("#close-task-config").addEventListener("click", closeTaskConfig);
elements.taskConfigDialog.addEventListener("cancel", (event) => { event.preventDefault(); closeTaskConfig(); });
document.querySelector("#add-task-time").addEventListener("click", () => { appendTaskTime("09:00", state.taskConfig?.modes[0]); state.taskConfigDirty = true; });
document.querySelector("#reset-task-prompt").addEventListener("click", () => { if (state.taskConfig && confirm("恢复默认 Prompt？当前未保存的 Prompt 将被替换。")) { document.querySelector("#task-prompt").value = state.taskConfig.defaultPrompt; state.taskConfigDirty = true; } });
document.querySelector("#view-all-runs").addEventListener("click", () => {
  const task = state.selectedTask;
  state.selectedTask = null;
  if (state.dashboard) {
    renderDashboard(state.dashboard);
    elements.tasks.querySelector(`[data-select-task="${CSS.escape(task)}"]`)?.focus();
  }
});
document.querySelector("#close-dialog").addEventListener("click", () => elements.dialog.close());
elements.dialog.addEventListener("close", () => {
  if (!elements.dialog.open) elements.dialogReport.replaceChildren();
});
document.querySelector("#portfolio-open").addEventListener("click", openPortfolio);
document.querySelector("#close-portfolio-dialog").addEventListener("click", () => setView("chat"));
document.querySelector("#position-form").addEventListener("submit", savePosition);
document.querySelector("#cancel-position-edit").addEventListener("click", resetPositionForm);
document.querySelector("#run-portfolio-check").addEventListener("click", runPortfolioCheck);
elements.portfolioRows.closest("table")?.addEventListener("click", (event) => {
  const button = event.target.closest(".portfolio-sort");
  if (!button) return;
  const key = button.dataset.sortKey;
  if (!key) return;
  if (state.portfolioSort.key === key) {
    state.portfolioSort.direction = state.portfolioSort.direction === "desc" ? "asc" : "desc";
  } else {
    state.portfolioSort.key = key;
    state.portfolioSort.direction = "desc";
  }
  renderPortfolio(state.positions);
});
document.querySelector("#refresh-indices").addEventListener("click", (event) => {
  const button = event.currentTarget;
  if (button instanceof HTMLButtonElement) button.dataset.refreshing = "1";
  loadMarketIndices();
});
bindIntradaySparkHover();
elements.indicesRows.addEventListener("click", (event) => {
  const button = event.target.closest("[data-trend-symbol]");
  if (button) openTrend(button.dataset.trendSymbol, button.dataset.trendName, "1d", "indices");
});
document.querySelector("#close-trend-dialog").addEventListener("click", closeHoldingTrend);
document.querySelector("#trend-dialog").addEventListener("close", clearTrendChart);
document.querySelector("#trend-periods").addEventListener("click", (event) => {
  const button = event.target.closest("[data-ktype]");
  if (!button || !state.trendSymbol) return;
  openTrend(state.trendSymbol, state.trendName, button.dataset.ktype, state.trendSource);
});
for (const [id, key] of [["#trend-toggle-ma", "showMA"], ["#trend-toggle-bands", "showBands"], ["#trend-toggle-volume", "showVolume"]]) {
  document.querySelector(id).addEventListener("click", (event) => {
    state.trendOptions[key] = !state.trendOptions[key];
    event.currentTarget.setAttribute("aria-pressed", String(state.trendOptions[key]));
    paintTrendChart();
  });
}
window.addEventListener("resize", resizeTrendChart);
document.querySelector("#atr-stop-multiplier").addEventListener("change", saveAtrMultiplier);
document.querySelector("#capability-details").addEventListener("click", () => openCapabilities(true));
document.querySelector("#close-capability-dialog").addEventListener("click", () => setView("chat"));
document.querySelector("#refresh-capabilities").addEventListener("click", () => openCapabilities(true));
document.querySelector("#add-mcp").addEventListener("click", () => openMcpForm());
document.querySelector("#cancel-mcp").addEventListener("click", closeMcpForm);
elements.mcpForm.addEventListener("submit", saveMcp);
document.querySelector("#tavily-key-add-btn")?.addEventListener("click", () => {
  const input = document.querySelector("#tavily-key-add");
  const value = input?.value.trim() ?? "";
  if (!value) {
    showToast("请先粘贴要新增的 Key。");
    return;
  }
  tavilyKeyEditor.pendingAdd.push({ value, mask: maskTavilyKeyPreview(value) });
  input.value = "";
  renderTavilyKeysEditor();
});
document.querySelector("#tavily-keys-list")?.addEventListener("click", (event) => {
  const toggle = event.target.closest("[data-tavily-fp].tavily-key-toggle, .tavily-key-toggle[data-tavily-fp]");
  if (toggle) {
    const fingerprint = toggle.dataset.tavilyFp;
    const item = tavilyKeyEditor.retained.find((entry) => entry.fingerprint === fingerprint);
    if (item) item.remove = !item.remove;
    renderTavilyKeysEditor();
    return;
  }
  const pendingRemove = event.target.closest(".tavily-key-pending-remove");
  if (pendingRemove) {
    const index = Number.parseInt(pendingRemove.dataset.tavilyPending || "", 10);
    if (Number.isInteger(index)) tavilyKeyEditor.pendingAdd.splice(index, 1);
    renderTavilyKeysEditor();
  }
});
document.querySelector("#close-tavily-probe")?.addEventListener("click", () => {
  document.querySelector("#tavily-probe-dialog")?.close();
});
elements.mcpLedger.addEventListener("change", onMcpChange);
elements.mcpLedger.addEventListener("click", onMcpClick);

loadDashboard();
loadPortfolio();
prefetchRadar();
restoreConversation();
setInterval(loadDashboard, 12_000);

async function loadDashboard() {
  const request = ++state.dashboardRequest;
  const errorLabel = document.querySelector("#task-load-error");
  try {
    const response = await fetch("/api/dashboard");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (request !== state.dashboardRequest) return;
    state.dashboard = data;
    renderDashboard(data);
    errorLabel.hidden = true;
    const { provider, model } = data.agent;
    elements.systemStatus.textContent = `${provider} · ${model.split("/").filter(Boolean).at(-1)}`;
    elements.systemStatus.title = `${provider} / ${model}`;
    document.body.dataset.connection = "ready";
    await loadNotifications();
  } catch (error) {
    if (request !== state.dashboardRequest) return;
    errorLabel.textContent = state.dashboard ? "刷新失败，当前显示上一次读取的记录。" : "读取任务失败，请点击刷新重试。";
    errorLabel.hidden = false;
    document.body.dataset.connection = "error";
    elements.systemStatus.textContent = "本地服务连接异常";
    console.error(error);
  }
}

const CHART_PANEL_DEFAULT = { width: 480, height: 300 };
const CHART_GRID_SNAP = 40;
const CHART_PANEL_GAP = 12;
const CHART_PANEL_ORDER = [
  "rise-fall-panel",
  "fear-greed-panel",
  "equity-bond-panel",
  "national-team-panel",
  "industry-panorama-panel",
];
const CHART_PANEL_DEFAULT_POS = {
  "rise-fall-panel": { x: 0, y: 0 },
  "fear-greed-panel": { x: 440, y: 0 },
  "equity-bond-panel": { x: 0, y: 400 },
  "national-team-panel": { x: 540, y: 400 },
  "industry-panorama-panel": { x: 0, y: 800 },
};
let chartResize = null;
let chartResizeFrame = 0;
let chartDrag = null;
let chartDragResolveFrame = 0;
let chartLoadSeq = 0;

function readChartSizes() {
  try { return JSON.parse(localStorage.getItem("livermore.chartSizes") || "{}"); }
  catch { return {}; }
}

function readChartPositions() {
  try { return JSON.parse(localStorage.getItem("livermore.chartPositions") || "{}"); }
  catch { return {}; }
}

function saveChartPosition(id, x, y) {
  const positions = readChartPositions();
  positions[id] = { x, y };
  localStorage.setItem("livermore.chartPositions", JSON.stringify(positions));
}

function chartPanelPosition(id) {
  const saved = readChartPositions()[id];
  const x = Number(saved?.x);
  const y = Number(saved?.y);
  if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  return CHART_PANEL_DEFAULT_POS[id] || { x: 0, y: 0 };
}

function snapChartCoord(value) {
  return Math.max(0, Math.round(value / CHART_GRID_SNAP) * CHART_GRID_SNAP);
}

function chartGridMaxWidth() {
  const grid = document.querySelector("#chart-grid");
  const width = grid?.clientWidth ?? 0;
  return width > 0 ? width : 320;
}

function chartPanelLayoutWidth(panel) {
  return panel.offsetWidth || Number.parseInt(panel.style.width, 10) || CHART_PANEL_DEFAULT.width;
}

function chartPanelLayoutHeight(panel) {
  return panel.offsetHeight || Number.parseInt(panel.style.height, 10) || CHART_PANEL_DEFAULT.height;
}

function chartCanvasReady() {
  if (state.view !== "charts" || chartState.expandedChart) return false;
  const page = document.querySelector(".charts-page");
  const grid = document.querySelector("#chart-grid");
  if (!page || !grid || grid.clientWidth <= 0) return false;
  if (getComputedStyle(page).display === "none") return false;
  const panel = grid.querySelector(".chart-panel:not(.expanded)");
  return Boolean(panel && chartPanelLayoutWidth(panel) >= 320);
}

function clampChartPanelPosition(panel, x, y, options = {}) {
  const width = chartPanelLayoutWidth(panel);
  const maxX = Math.max(0, chartGridMaxWidth() - width);
  const boundedX = Math.min(maxX, Math.max(0, x));
  const boundedY = Math.max(0, y);
  if (options.snap) {
    return { x: snapChartCoord(boundedX), y: snapChartCoord(boundedY) };
  }
  return { x: boundedX, y: boundedY };
}

function syncChartPanelRect(rect) {
  rect.x = Number.parseInt(rect.el.style.left, 10) || 0;
  rect.y = Number.parseInt(rect.el.style.top, 10) || 0;
  rect.w = chartPanelLayoutWidth(rect.el);
  rect.h = chartPanelLayoutHeight(rect.el);
}

function clampAllChartPanelsInBounds(options = {}) {
  if (!chartCanvasReady()) return;
  for (const rect of collectChartPanelRects()) {
    syncChartPanelRect(rect);
    const clamped = clampChartPanelPosition(rect.el, rect.x, rect.y, options);
    rect.x = clamped.x;
    rect.y = clamped.y;
    applyChartPanelRect(rect);
  }
  saveAllChartPositions();
  updateChartGridMinHeight();
}

function chartLayoutHasOverlap() {
  const rects = collectChartPanelRects();
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      if (chartRectsOverlap(rects[i], rects[j])) return true;
    }
  }
  return false;
}

function repairChartLayout() {
  if (!chartCanvasReady() || chartDrag || chartResize) return;
  enforceMinimumChartGaps();
  clampAllChartPanelsInBounds({ snap: false });
  enforceMinimumChartGaps();
  if (chartLayoutHasOverlap()) compactChartPanels(true);
}

function updateChartGridMinHeight() {
  const grid = document.querySelector("#chart-grid");
  if (!grid) return;
  let maxBottom = 560;
  grid.querySelectorAll(".chart-panel:not(.expanded)").forEach((panel) => {
    const top = Number.parseInt(panel.style.top, 10) || 0;
    maxBottom = Math.max(maxBottom, top + chartPanelLayoutHeight(panel) + CHART_GRID_SNAP);
  });
  grid.style.minHeight = `${maxBottom}px`;
}

function collectChartPanelRects() {
  const grid = document.querySelector("#chart-grid");
  if (!grid) return [];
  return Array.from(grid.querySelectorAll(".chart-panel:not(.expanded)")).map((panel) => ({
    id: panel.id,
    el: panel,
    x: Number.parseInt(panel.style.left, 10) || 0,
    y: Number.parseInt(panel.style.top, 10) || 0,
    w: chartPanelLayoutWidth(panel),
    h: chartPanelLayoutHeight(panel),
  }));
}

function chartRectsOverlap(a, b) {
  const gap = CHART_PANEL_GAP;
  return a.x < b.x + b.w + gap
    && a.x + a.w + gap > b.x
    && a.y < b.y + b.h + gap
    && a.y + a.h + gap > b.y;
}

function pushAwayFromAnchor(anchor, victim) {
  const gap = CHART_PANEL_GAP;
  const obstacles = collectChartPanelRects().filter((rect) => rect.id !== victim.id);
  obstacles.forEach(syncChartPanelRect);
  const maxBottom = Math.max(anchor.y + anchor.h, ...obstacles.map((rect) => rect.y + rect.h));
  const moves = [
    { x: anchor.x + anchor.w + gap, y: victim.y },
    { x: anchor.x - victim.w - gap, y: victim.y },
    { x: victim.x, y: anchor.y + anchor.h + gap },
    { x: victim.x, y: Math.max(0, anchor.y - victim.h - gap) },
    { x: anchor.x + anchor.w + gap, y: anchor.y + anchor.h + gap },
    { x: Math.max(0, anchor.x - victim.w - gap), y: anchor.y + anchor.h + gap },
    { x: 0, y: maxBottom + gap },
    { x: victim.x, y: maxBottom + gap },
  ];
  let best = null;
  let bestScore = Infinity;
  for (const move of moves) {
    const clamped = clampChartPanelPosition(victim.el, move.x, move.y);
    const probe = { ...victim, x: clamped.x, y: clamped.y };
    if (obstacles.some((other) => chartRectsOverlap(other, probe))) continue;
    const score = Math.abs(clamped.x - victim.x) + Math.abs(clamped.y - victim.y);
    if (score < bestScore) {
      bestScore = score;
      best = clamped;
    }
  }
  return best ?? clampChartPanelPosition(victim.el, 0, maxBottom + gap);
}

function applyChartPanelRect(rect) {
  rect.el.style.left = `${rect.x}px`;
  rect.el.style.top = `${rect.y}px`;
}

function saveAllChartPositions() {
  if (!chartCanvasReady()) return;
  const positions = readChartPositions();
  for (const rect of collectChartPanelRects()) {
    positions[rect.id] = { x: rect.x, y: rect.y };
  }
  localStorage.setItem("livermore.chartPositions", JSON.stringify(positions));
}

function enforceMinimumChartGaps(pinnedId = null) {
  if (!chartCanvasReady() || chartDrag) return;
  for (let iteration = 0; iteration < 32; iteration += 1) {
    const rects = collectChartPanelRects();
    let fixed = false;
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i];
        const b = rects[j];
        syncChartPanelRect(a);
        syncChartPanelRect(b);
        if (!chartRectsOverlap(a, b)) continue;
        let anchor = a;
        let victim = b;
        if (pinnedId === b.id) {
          anchor = b;
          victim = a;
        } else if (pinnedId !== a.id && (b.y > a.y || (b.y === a.y && b.x > a.x))) {
          anchor = a;
          victim = b;
        }
        const next = pushAwayFromAnchor(anchor, victim);
        if (!next) continue;
        victim.x = next.x;
        victim.y = next.y;
        applyChartPanelRect(victim);
        fixed = true;
      }
    }
    if (!fixed) break;
  }
  saveAllChartPositions();
}

function resolveChartLayout(anchorId) {
  const rects = collectChartPanelRects();
  const anchor = rects.find((rect) => rect.id === anchorId);
  if (!anchor) return;
  const victims = rects.filter((rect) => rect.id !== anchorId);
  for (let iteration = 0; iteration < 48; iteration += 1) {
    let moved = false;
    syncChartPanelRect(anchor);
    victims.sort((left, right) => {
      const leftOverlap = Math.max(0, Math.min(anchor.x + anchor.w, left.x + left.w) - Math.max(anchor.x, left.x))
        * Math.max(0, Math.min(anchor.y + anchor.h, left.y + left.h) - Math.max(anchor.y, left.y));
      const rightOverlap = Math.max(0, Math.min(anchor.x + anchor.w, right.x + right.w) - Math.max(anchor.x, right.x))
        * Math.max(0, Math.min(anchor.y + anchor.h, right.y + right.h) - Math.max(anchor.y, right.y));
      return rightOverlap - leftOverlap;
    });
    for (const victim of victims) {
      syncChartPanelRect(victim);
      if (!chartRectsOverlap(anchor, victim)) continue;
      const next = pushAwayFromAnchor(anchor, victim);
      if (!next) {
        const fallback = clampChartPanelPosition(victim.el, victim.x, anchor.y + anchor.h + CHART_PANEL_GAP);
        victim.x = fallback.x;
        victim.y = fallback.y;
      } else {
        victim.x = next.x;
        victim.y = next.y;
      }
      applyChartPanelRect(victim);
      moved = true;
    }
    for (let i = 0; i < victims.length; i += 1) {
      for (let j = i + 1; j < victims.length; j += 1) {
        const a = victims[i];
        const b = victims[j];
        syncChartPanelRect(a);
        syncChartPanelRect(b);
        if (!chartRectsOverlap(a, b)) continue;
        const victim = b;
        const fixed = a;
        const next = pushAwayFromAnchor(fixed, victim);
        if (next) {
          victim.x = next.x;
          victim.y = next.y;
          applyChartPanelRect(victim);
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
}

function compactChartPanels(force = false) {
  if (!force && (chartState.expandedChart || chartDrag || chartResize)) return;
  if (!chartCanvasReady()) return;
  const grid = document.querySelector("#chart-grid");
  if (!grid) return;
  const order = new Map(CHART_PANEL_ORDER.map((id, index) => [id, index]));
  const rects = collectChartPanelRects().sort((left, right) => {
    const leftIndex = order.get(left.id) ?? 99;
    const rightIndex = order.get(right.id) ?? 99;
    if (leftIndex !== rightIndex) return leftIndex - rightIndex;
    return left.y - right.y || left.x - right.x;
  });
  const maxWidth = chartGridMaxWidth();
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const rect of rects) {
    if (x > 0 && x + rect.w > maxWidth) {
      x = 0;
      y = snapChartCoord(y + rowHeight + CHART_PANEL_GAP);
      rowHeight = 0;
    }
    rect.x = x;
    rect.y = y;
    applyChartPanelRect(rect);
    x = rect.x + rect.w + CHART_PANEL_GAP;
    rowHeight = Math.max(rowHeight, rect.h);
  }
  clampAllChartPanelsInBounds({ snap: false });
}

function chartPanelSize(id) {
  const saved = readChartSizes()[id];
  const fallback = id === "equity-bond-panel" ? { width: 520, height: 360 }
    : id === "rise-fall-panel" ? { width: 400, height: 380 }
    : id === "industry-panorama-panel" ? { width: 640, height: 420 }
    : CHART_PANEL_DEFAULT;
  const width = Number(saved?.width);
  const height = Number(saved?.height);
  return {
    width: Number.isFinite(width) ? width : fallback.width,
    height: Number.isFinite(height) ? height : fallback.height,
  };
}

function chartPanelBox(id, body) {
  const size = chartPanelSize(id);
  const pos = chartPanelPosition(id);
  const expanded = chartState.expandedChart === id;
  const icon = expanded ? "i-collapse" : "i-expand";
  const label = expanded ? "还原图表" : "放大图表";
  const place = expanded ? "" : `left:${pos.x}px;top:${pos.y}px;`;
  return `<article class="chart-panel${expanded ? " expanded" : ""}" id="${id}" style="width:${size.width}px;height:${size.height}px;${place}">${body}<button type="button" class="chart-drag" data-chart-drag aria-label="拖动图表位置" title="拖动位置"></button><button class="icon-button chart-expand" type="button" data-chart-expand aria-pressed="${expanded}" aria-label="${label}"><svg class="icon"><use href="#${icon}"/></svg></button><span class="chart-panel-size">${size.width} × ${size.height}</span><button class="chart-resize" type="button" data-chart-resize aria-label="拖动调整图表大小"></button></article>`;
}

function syncChartPanelMetric(panel) {
  const label = panel?.querySelector(".chart-panel-size");
  if (!label) return;
  label.textContent = `${panel.offsetWidth} × ${panel.offsetHeight}`;
}

function toggleChartExpand(id) {
  if (!id) return;
  chartState.expandedChart = chartState.expandedChart === id ? null : id;
  const backdrop = document.querySelector("#chart-expand-backdrop");
  if (backdrop) backdrop.hidden = chartState.expandedChart === null;
  if (id === "fear-greed-panel" && chartState.fearGreed?.latest) renderFearGreedPanel();
  else if (id === "equity-bond-panel" && chartState.equityBond?.latest) renderEquityBondPanel();
  else if (id === "national-team-panel" && chartState.nationalTeam?.latest) renderNationalTeamPanel();
  else if (id === "rise-fall-panel" && chartState.riseFall?.success) renderRiseFallPanel();
  else if (id === "industry-panorama-panel" && chartState.industryPanorama?.success) renderIndustryPanoramaPanel();
  else {
    const panel = document.getElementById(id);
    if (!panel) return;
    const expanded = chartState.expandedChart === id;
    panel.classList.toggle("expanded", expanded);
    const button = panel.querySelector("[data-chart-expand]");
    button?.setAttribute("aria-pressed", String(expanded));
    button?.setAttribute("aria-label", expanded ? "还原图表" : "放大图表");
    button?.querySelector("use")?.setAttribute("href", expanded ? "#i-collapse" : "#i-expand");
    syncChartPanelMetric(panel);
  }
}

function saveChartPanelSize(id, width, height) {
  const sizes = readChartSizes();
  sizes[id] = { width: Math.round(width), height: Math.round(height) };
  localStorage.setItem("livermore.chartSizes", JSON.stringify(sizes));
}

function startChartResize(event) {
  const handle = event.target.closest("[data-chart-resize]");
  if (!handle || chartResize || handle.closest(".chart-panel")?.classList.contains("expanded")) return;
  event.preventDefault();
  const panel = handle.closest(".chart-panel");
  chartResize = {
    panel,
    startX: event.clientX,
    startY: event.clientY,
    width: panel.offsetWidth,
    height: panel.offsetHeight,
    moved: false,
  };
  document.addEventListener("pointermove", moveChartResize);
  document.addEventListener("pointerup", endChartResize);
  document.addEventListener("pointercancel", endChartResize);
}

function moveChartResize(event) {
  if (!chartResize) return;
  if (!chartResize.moved) {
    const dx = event.clientX - chartResize.startX;
    const dy = event.clientY - chartResize.startY;
    if (dx * dx + dy * dy < CHART_DRAG_THRESHOLD * CHART_DRAG_THRESHOLD) return;
    chartResize.moved = true;
    chartResize.panel.classList.add("resizing");
    document.body.classList.add("chart-resizing");
  }
  const grid = document.querySelector("#chart-grid");
  const maxWidth = Math.max(320, grid.clientWidth);
  const width = Math.min(maxWidth, Math.max(320, chartResize.width + event.clientX - chartResize.startX));
  const height = Math.min(760, Math.max(220, chartResize.height + event.clientY - chartResize.startY));
  chartResize.panel.style.width = `${Math.round(width)}px`;
  chartResize.panel.style.height = `${Math.round(height)}px`;
  syncChartPanelMetric(chartResize.panel);
  cancelAnimationFrame(chartResizeFrame);
  chartResizeFrame = requestAnimationFrame(() => layoutResizedChart(chartResize?.panel));
}

function endChartResize() {
  if (!chartResize) return;
  const panel = chartResize.panel;
  const moved = chartResize.moved;
  cancelAnimationFrame(chartResizeFrame);
  panel.classList.remove("resizing");
  document.body.classList.remove("chart-resizing");
  chartResize = null;
  document.removeEventListener("pointermove", moveChartResize);
  document.removeEventListener("pointerup", endChartResize);
  document.removeEventListener("pointercancel", endChartResize);
  if (!moved) return;
  saveChartPanelSize(panel.id, panel.offsetWidth, panel.offsetHeight);
  const clamped = clampChartPanelPosition(panel, Number.parseInt(panel.style.left, 10) || 0, Number.parseInt(panel.style.top, 10) || 0);
  panel.style.left = `${clamped.x}px`;
  panel.style.top = `${clamped.y}px`;
  layoutResizedChart(panel);
  resolveChartLayout(panel.id);
  clampAllChartPanelsInBounds();
  enforceMinimumChartGaps(panel.id);
}

function layoutResizedChart(panel) {
  if (panel?.id === "national-team-panel") layoutFlowChart();
  else if (panel?.id === "equity-bond-panel") layoutEquityBondChart();
  else layoutFearGreedChart();
}

function mountChartPanel(html) {
  const holder = document.createElement("template");
  holder.innerHTML = html.trim();
  const next = holder.content.firstElementChild;
  if (!next) return;
  const current = document.getElementById(next.id);
  if (current) current.replaceWith(next);
  else document.querySelector("#chart-grid").append(next);
  updateChartGridMinHeight();
}

async function loadCharts() {
  const seq = ++chartLoadSeq;
  const grid = document.querySelector("#chart-grid");
  grid.innerHTML = `${chartPanelBox("rise-fall-panel", `<p class="chart-empty">正在读取大A涨跌家数…</p>`)}${chartPanelBox("fear-greed-panel", `<p class="chart-empty">正在读取韭圈恐贪指数…</p>`)}${chartPanelBox("equity-bond-panel", `<p class="chart-empty">正在读取股债性价比…</p>`)}${chartPanelBox("national-team-panel", `<p class="chart-empty">正在汇总国家队宽基 ETF 净买卖…</p>`)}${chartPanelBox("industry-panorama-panel", `<p class="chart-empty">正在读取行业全景…</p>`)}`;
  repairChartLayout();
  await Promise.all([loadRiseFallChart(), loadFearGreedChart(), loadEquityBondChart(), loadNationalTeamChart(), loadIndustryPanoramaChart()]);
  if (seq !== chartLoadSeq || state.view !== "charts") return;
  repairChartLayout();
}

async function loadFearGreedChart() {
  try {
    const response = await fetch("/api/charts/fear-greed");
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.message || data.error || `HTTP ${response.status}`);
    chartState.fearGreed = data;
    renderFearGreedPanel();
  } catch (error) {
    mountChartPanel(chartPanelBox("fear-greed-panel", `<header class="chart-panel-head"><div><p class="eyebrow">韭圈儿</p><h3>恐贪指数</h3></div></header><p class="chart-empty">${escapeHtml(error.message)}</p>`));
  }
}

async function loadEquityBondChart() {
  const index = chartState.equityIndex;
  const method = chartState.equityPe;
  try {
    const response = await fetch(`/api/charts/equity-bond?index=${encodeURIComponent(index)}&pe=${encodeURIComponent(method)}`);
    const data = await response.json();
    if (index !== chartState.equityIndex || method !== chartState.equityPe) return;
    if (!response.ok || !data.success) throw new Error(data.message || data.error || `HTTP ${response.status}`);
    chartState.equityBond = data;
    renderEquityBondPanel();
  } catch (error) {
    if (index !== chartState.equityIndex || method !== chartState.equityPe) return;
    mountChartPanel(chartPanelBox("equity-bond-panel", `<header class="chart-panel-head"><div><p class="eyebrow">韭圈儿</p><h3>股债性价比</h3></div></header><p class="chart-empty">${escapeHtml(error.message)}</p>`));
  }
}

async function loadNationalTeamChart() {
  try {
    const response = await fetch("/api/charts/national-team");
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.message || data.error || `HTTP ${response.status}`);
    chartState.nationalTeam = data;
    renderNationalTeamPanel();
  } catch (error) {
    mountChartPanel(chartPanelBox("national-team-panel", `<header class="chart-panel-head"><div><p class="eyebrow">宽基 ETF</p><h3>国家队净买卖</h3></div></header><p class="chart-empty">${escapeHtml(error.message)}</p>`));
  }
}

async function loadRiseFallChart() {
  try {
    const response = await fetch("/api/charts/rise-fall");
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.message || data.error || `HTTP ${response.status}`);
    chartState.riseFall = data;
    renderRiseFallPanel();
  } catch (error) {
    mountChartPanel(chartPanelBox("rise-fall-panel", `<header class="chart-panel-head"><div><p class="eyebrow">富途 · 沪深 A 股</p><h3>涨跌家数</h3></div></header><p class="chart-empty">${escapeHtml(error.message)}</p>`));
  }
}

function breadthColor(value) {
  if (value == null || !Number.isFinite(value)) return "transparent";
  const clamped = Math.max(0, Math.min(100, value));
  if (document.documentElement.dataset.moyu === "on") {
    const linear = Math.abs(clamped - 50) / 50;
    const ratio = linear ** 0.65;
    const gray = clamped >= 50
      ? Math.round(247 - ratio * (247 - 22))
      : Math.round(247 - ratio * (247 - 17));
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  const linear = Math.abs(clamped - 50) / 50;
  const ratio = linear ** 0.65;
  const r = clamped >= 50 ? Math.round(255 - ratio * (255 - 207)) : Math.round(255 - ratio * 255);
  const g = clamped >= 50 ? Math.round(255 - ratio * (255 - 42)) : Math.round(255 - ratio * (255 - 135));
  const b = clamped >= 50 ? Math.round(255 - ratio * (255 - 42)) : Math.round(255 - ratio * (255 - 58));
  return `rgb(${r}, ${g}, ${b})`;
}

function breadthTextClass(value) {
  if (value == null || !Number.isFinite(value)) return "industry-panorama-muted";
  const clamped = Math.max(0, Math.min(100, value));
  const ratio = (Math.abs(clamped - 50) / 50) ** 0.65;
  if (document.documentElement.dataset.moyu === "on") {
    return ratio > 0.32 ? "industry-panorama-dark" : "industry-panorama-oncolor";
  }
  return ratio > 0.35 ? "industry-panorama-oncolor" : "industry-panorama-dark";
}

function panoramaWeightSpan(count, globalMax) {
  if (!globalMax) return 2;
  const ratio = count / globalMax;
  if (ratio >= 0.9) return 6;
  if (ratio >= 0.75) return 5;
  if (ratio >= 0.55) return 4;
  return 2;
}

function panoramaMinHeight(count, globalMax) {
  if (!globalMax) return 52;
  const ratio = count / globalMax;
  if (ratio >= 0.9) return 76;
  if (ratio >= 0.75) return 64;
  return 52;
}

function buildIndustryPanoramaRows(industryMap, globalMax) {
  const columnsPerRow = 22;
  const orderedGroups = [...INDUSTRY_PANORAMA_GROUPS].sort((a, b) => {
    const sum = (group) => group.industries.reduce((total, industry) => total + (industryMap.get(industry)?.totalCount || 0), 0);
    return sum(b) - sum(a);
  });
  const tiles = orderedGroups.flatMap((group) => group.industries.map((industry) => {
    const stat = industryMap.get(industry);
    const count = stat?.totalCount ?? 0;
    return {
      industry,
      breadthValue: stat?.breadthPct ?? null,
      span: panoramaWeightSpan(count, globalMax),
      minHeight: panoramaMinHeight(count, globalMax),
    };
  }));
  const rows = [];
  let currentRow = [];
  let currentWidth = 0;
  for (const tile of tiles) {
    if (currentWidth + tile.span > columnsPerRow && currentRow.length > 0) {
      rows.push(currentRow);
      currentRow = [tile];
      currentWidth = tile.span;
    } else {
      currentRow.push(tile);
      currentWidth += tile.span;
    }
  }
  if (currentRow.length > 0) rows.push(currentRow);
  const lastRow = rows.at(-1);
  if (lastRow?.length) {
    let deficit = columnsPerRow - lastRow.reduce((sum, tile) => sum + tile.span, 0);
    let idx = lastRow.length - 1;
    while (deficit > 0) {
      lastRow[idx].span += 1;
      deficit -= 1;
      idx -= 1;
      if (idx < 0) idx = lastRow.length - 1;
    }
  }
  return rows;
}

async function loadIndustryPanoramaChart() {
  try {
    const response = await fetch("/api/charts/industry-panorama?limit=1");
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.message || data.error || `HTTP ${response.status}`);
    chartState.industryPanorama = data;
    renderIndustryPanoramaPanel();
  } catch (error) {
    mountChartPanel(chartPanelBox("industry-panorama-panel", `<header class="chart-panel-head"><div><h3>今日行业全景</h3></div></header><p class="chart-empty">${escapeHtml(error.message)}</p>`));
  }
}

function renderIndustryPanoramaPanel() {
  const data = chartState.industryPanorama;
  if (!data?.success || !data.dates?.length) return;
  const latestDate = data.dates[0];
  const industryMap = new Map();
  for (const item of data.records || []) {
    if (item.date !== latestDate || item.breadth_type !== "industry") continue;
    industryMap.set(item.sector, {
      breadthPct: Number.isFinite(Number(item.breadth_pct)) ? Number(item.breadth_pct) : null,
      totalCount: Number(item.total_count || 0),
    });
  }
  const globalMax = Math.max(1, ...Array.from(industryMap.values(), (item) => item.totalCount));
  const rows = buildIndustryPanoramaRows(industryMap, globalMax);
  const tiles = rows.map((row) => `
      <div class="industry-panorama-row">
        ${row.map((tile) => {
    const href = `${INDUSTRY_PANORAMA_EXTERNAL}?industry=${encodeURIComponent(tile.industry)}`;
    const label = escapeHtml(tile.industry);
    const value = tile.breadthValue;
    return `<a class="industry-panorama-tile ${breadthTextClass(value)}" href="${href}" target="_blank" rel="noopener noreferrer" style="grid-column:span ${tile.span} / span ${tile.span};min-height:${tile.minHeight}px;background-color:${breadthColor(value)}" title="高于 MA20 占比 ${value == null ? "—" : value.toFixed(1)}%"><span class="industry-panorama-value">${value == null ? "—" : value.toFixed(0)}</span><span class="industry-panorama-label">${label}</span></a>`;
  }).join("")}
      </div>`).join("");
  const note = document.documentElement.dataset.moyu === "on"
    ? "各行业高于 MA20 的占比（摸鱼模式为灰度显示）。"
    : "各行业成分股收盘价高于 MA20 的占比；色越绿越偏强、越红越偏弱。";
  mountChartPanel(chartPanelBox("industry-panorama-panel", `
      <header class="chart-panel-head">
        <div><h3>今日行业全景</h3></div>
        <div class="chart-panel-tools">
          <time>${escapeHtml(latestDate)}</time>
          <button class="icon-button" type="button" data-refresh-charts aria-label="刷新图表">↻</button>
        </div>
      </header>
      <p class="equity-note">${escapeHtml(note)}</p>
      <div class="industry-panorama-wrap"><div class="industry-panorama-body">${tiles}</div></div>`));
}

function renderRiseFallPanel() {
  const data = chartState.riseFall;
  if (!data?.success) return;
  const count = (value) => Number(value).toLocaleString("zh-CN");
  mountChartPanel(chartPanelBox("rise-fall-panel", `
      <header class="chart-panel-head">
        <div><p class="eyebrow">富途 · 沪深 A 股</p><h3>涨跌家数</h3></div>
        <div class="chart-panel-tools">
          <time>${escapeHtml(data.date || "")}</time>
          <button class="icon-button" type="button" data-refresh-charts aria-label="刷新图表">↻</button>
        </div>
      </header>
      <div class="rise-fall-stage">${riseFallDonut(data)}</div>
      <p class="rise-fall-legend"><span>上涨 <b>${count(data.rise)}</b></span><span>下跌 <b>${count(data.fall)}</b></span><span>平盘 <b>${count(data.flat)}</b></span><span>涨停 <b>${count(data.limitUp)}</b></span><span>跌停 <b>${count(data.limitDown)}</b></span></p>`));
}

function riseFallDonut(data) {
  const rise = Number(data.rise) || 0;
  const fall = Number(data.fall) || 0;
  const flat = Number(data.flat) || 0;
  const total = rise + fall + flat;
  const radius = 68;
  const circumference = 2 * Math.PI * radius;
  const parts = [
    { value: rise, kind: "rise" },
    { value: flat, kind: "flat" },
    { value: fall, kind: "fall" },
  ].filter((part) => part.value > 0);
  let cursor = 0;
  const arcs = parts.map((part) => {
    const length = total > 0 ? (part.value / total) * circumference : 0;
    const arc = `<circle class="rise-fall-${part.kind}" cx="100" cy="100" r="${radius}" fill="none" stroke-width="24" stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-cursor}"/>`;
    cursor += length;
    return arc;
  }).join("");
  const percent = rise + fall > 0 ? `${Math.round(Number(data.heat) * 100)}%` : "—";
  return `<svg class="rise-fall-chart" viewBox="0 0 200 200" role="img" aria-label="上涨 ${rise} 家，下跌 ${fall} 家，平盘 ${flat} 家"><g transform="rotate(-90 100 100)">${arcs}</g><text class="rise-fall-percent" x="100" y="96" text-anchor="middle">${percent}</text><text class="rise-fall-caption" x="100" y="116" text-anchor="middle">上涨占比</text></svg>`;
}

function renderFearGreedPanel() {
  const data = chartState.fearGreed;
  const latest = data?.latest;
  if (!latest) return;
  chartState.fearGreedWindow = fearGreedWindow(data.points, chartState.fearGreedRange);
  const ranges = [[92, "3 个月"], [366, "1 年"], [0, "全部"]];
  mountChartPanel(chartPanelBox("fear-greed-panel", `
      <header class="chart-panel-head">
        <div><p class="eyebrow">韭圈儿</p><h3>恐贪指数</h3></div>
        <div class="chart-panel-tools">
          <div class="chart-ranges">${ranges.map(([days, label]) => `<button type="button" data-fear-range="${days}" class="${days === chartState.fearGreedRange ? "selected" : ""}">${label}</button>`).join("")}</div>
          <button class="icon-button" type="button" data-refresh-charts aria-label="刷新图表">↻</button>
        </div>
      </header>
      <div class="fear-readout ${escapeHtml(latest.band)}">
        <strong>${latest.value.toFixed(1)}</strong>
        <span>${escapeHtml(latest.label)}</span>
        <time>${escapeHtml(latest.date)}</time>
      </div>
      ${fearGreedGauge(latest.value)}
      <p class="fear-note">${escapeHtml(latest.note)}</p>
      <div class="fear-chart-wrap"></div>`));
  layoutFearGreedChart();
}

function renderEquityBondPanel() {
  const data = chartState.equityBond;
  const latest = data?.latest;
  if (!latest) return;
  chartState.equityWindow = fearGreedWindow(data.points, chartState.equityRange);
  const ranges = [[366, "1 年"], [366 * 5, "5 年"], [0, "10 年"]];
  const bond = data.bond;
  const temperature = data.temperature;
  const facts = [
    bond ? `<span>十年期国债 <b>${bond.yield.toFixed(2)}%</b></span>` : "",
    bond?.temperature != null ? `<span>债温 <b>${formatTemperature(bond.temperature)}</b></span>` : "",
    temperature ? `<span>万得全A股温 <b>${formatTemperature(temperature.value)}</b></span>` : "",
  ].filter(Boolean).join("");
  const factTitle = [
    bond ? `十年期国债取 ${bond.date} 的最新收益率，不随指数、口径和鼠标变化。` : "",
    bond?.temperature != null ? "债温越高，国债收益率处在历史越低的位置，债券越贵。" : "",
    temperature ? `股温只统计万得全A，数值越低表示股市越低估。${temperature.summary}` : "",
  ].filter(Boolean).join("");
  const note = data.peCategory === "fed"
    ? "FED 风险溢价是股票盈利收益率减去十年期国债收益率，公式是 1/市盈率 − 国债收益率。数值越高，说明股票相对债券越便宜。"
    : "溢价越高，股票相对债券越便宜。";
  const formula = data.formula ? `<span class="equity-info-formula">${escapeHtml(data.formula)}</span>` : "";
  const title = `<h3 class="equity-title"><span>${escapeHtml(data.peLabel)}</span><span class="equity-info"><button type="button" aria-label="${escapeHtml(data.peLabel)}说明"><svg class="equity-info-mark" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><path d="M12 8h.01"/></svg></button><span class="equity-info-tip"><span class="equity-info-note">${escapeHtml(note)}</span>${formula}</span></span></h3>`;
  mountChartPanel(chartPanelBox("equity-bond-panel", `
      <header class="chart-panel-head equity-head">
        <div class="equity-head-row">
          <div><p class="eyebrow">韭圈儿 · ${escapeHtml(data.indexName)}</p>${title}</div>
          <div class="chart-panel-tools">
            <div class="chart-ranges">${ranges.map(([days, label]) => `<button type="button" data-equity-range="${days}" class="${days === chartState.equityRange ? "selected" : ""}">${label}</button>`).join("")}</div>
            <button class="icon-button" type="button" data-refresh-charts aria-label="刷新图表">↻</button>
          </div>
        </div>
        ${facts ? `<p class="equity-snapshot" title="${escapeHtml(factTitle)}">${facts}</p>` : ""}
      </header>
      <div class="chart-switches chart-switches-equity">
        <div class="chart-switch chart-switch-index"><span>指数</span><div class="chart-ranges">${EQUITY_BOND_CHOICES.map(([code, label]) => `<button type="button" data-equity-index="${code}" class="${code === chartState.equityIndex ? "selected" : ""}">${label}</button>`).join("")}</div></div>
        <div class="chart-switch chart-switch-method"><span>口径</span><div class="chart-ranges">${EQUITY_BOND_METHODS.map(([method, label]) => `<button type="button" data-equity-pe="${method}" class="${method === chartState.equityPe ? "selected" : ""}">${label}</button>`).join("")}</div></div>
      </div>
      <div class="fear-readout equity-readout ${escapeHtml(latest.band)}">
        <strong>${latest.value.toFixed(2)}%</strong>
        <span>${escapeHtml(latest.label)}</span>
        <em>${latest.percentile == null ? "" : `近10年分位 ${latest.percentile.toFixed(1)}%`}</em>
        <time>${escapeHtml(latest.date)}</time>
      </div>
      <p class="equity-note">${escapeHtml(latest.note)}</p>
      <div class="fear-chart-wrap"></div>`));
  layoutEquityBondChart();
}

function formatTemperature(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function renderNationalTeamPanel() {
  const data = chartState.nationalTeam;
  const latest = data?.latest;
  if (!latest) return;
  chartState.flowWindow = flowWindow(data.points, chartState.nationalRange);
  const ranges = [[21, "1 个月"], [63, "3 个月"], [0, "1 年"]];
  const tone = latest.label === "净买入" ? "buy" : latest.label === "净卖出" ? "sell" : "flat";
  mountChartPanel(chartPanelBox("national-team-panel", `
      <header class="chart-panel-head">
        <div><p class="eyebrow">宽基 ETF</p><h3>国家队净买卖</h3></div>
        <div class="chart-panel-tools">
          <div class="chart-ranges">${ranges.map(([count, label]) => `<button type="button" data-flow-range="${count}" class="${count === chartState.nationalRange ? "selected" : ""}">${label}</button>`).join("")}</div>
          <button class="icon-button" type="button" data-refresh-charts aria-label="刷新图表">↻</button>
        </div>
      </header>
      <div class="fear-readout flow-readout ${tone}">
        <strong>${formatYi(latest.value)}</strong>
        <span>亿元</span>
        <em>${escapeHtml(latest.label)}</em>
        <time>${escapeHtml(latest.date)}</time>
      </div>
      <p class="fear-note">份额变化 × 当日净值</p>
      <div class="fear-chart-wrap"></div>`));
  layoutFlowChart();
}

function flowWindow(points, count) {
  if (!count || points.length <= count) return points;
  return points.slice(-count);
}

function formatYi(value, digits = 1) {
  if (!value) return "0";
  const text = Math.abs(value).toFixed(digits);
  return value > 0 ? `+${text}` : `-${text}`;
}

function moveFlowCursor(event) {
  const svg = event.target.closest(".flow-chart");
  const points = chartState.flowWindow;
  if (!svg || !points?.length || chartResize) { showFlowCursor(null); return; }
  const view = svg.viewBox.baseVal;
  if (!view.width || !view.height) return;
  const metrics = flowChartMetrics(points, view.width, view.height);
  const rect = svg.getBoundingClientRect();
  const viewX = (event.clientX - rect.left) / rect.width * metrics.width;
  if (viewX < metrics.left || viewX > metrics.left + metrics.plotW) { showFlowCursor(null); return; }
  const index = points.length === 1 ? 0 : Math.round((viewX - metrics.left) / metrics.plotW * (points.length - 1));
  showFlowCursor(points[index], index, metrics);
}

function showFlowCursor(point, index, metrics) {
  const panel = document.querySelector("#national-team-panel");
  const readout = panel?.querySelector(".flow-readout");
  const crosshair = panel?.querySelector(".fear-crosshair");
  const hover = panel?.querySelector(".fear-hover");
  const tooltip = panel?.querySelector(".fear-tooltip");
  const latest = chartState.nationalTeam?.latest;
  const shown = point || latest;
  if (!readout || !shown) return;
  const tone = shown.label === "净买入" ? "buy" : shown.label === "净卖出" ? "sell" : "flat";
  readout.className = `fear-readout flow-readout ${tone}`;
  readout.querySelector("strong").textContent = formatYi(shown.value);
  readout.querySelector("em").textContent = shown.label;
  readout.querySelector("time").textContent = shown.date;
  if (!crosshair || !hover || !tooltip) return;
  if (!point || !metrics) {
    crosshair.setAttribute("visibility", "hidden");
    hover.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
    return;
  }
  const x = metrics.x(index);
  const y = metrics.y(point.value);
  crosshair.setAttribute("x1", x.toFixed(1));
  crosshair.setAttribute("x2", x.toFixed(1));
  crosshair.setAttribute("y1", metrics.top);
  crosshair.setAttribute("y2", metrics.top + metrics.plotH);
  crosshair.removeAttribute("visibility");
  hover.setAttribute("cx", x.toFixed(1));
  hover.setAttribute("cy", y.toFixed(1));
  hover.removeAttribute("visibility");
  tooltip.hidden = false;
  tooltip.textContent = `${point.date}  ${formatYi(point.value)} 亿  ${point.label}`;
  const wrap = tooltip.parentElement.getBoundingClientRect();
  const svg = tooltip.parentElement.querySelector(".flow-chart").getBoundingClientRect();
  const left = svg.left - wrap.left + (x / metrics.width) * svg.width + 12;
  tooltip.style.left = `${Math.min(left, wrap.width - tooltip.offsetWidth - 8)}px`;
  tooltip.style.top = `${Math.max(8, svg.top - wrap.top + (y / metrics.height) * svg.height - 28)}px`;
}

function flowChartMetrics(points, width, height) {
  const values = points.map((point) => point.value);
  const frame = { width, height, left: 36, right: 8, top: 8, bottom: 16 };
  const plotW = Math.max(1, frame.width - frame.left - frame.right);
  const plotH = Math.max(1, frame.height - frame.top - frame.bottom);
  const pad = Math.max((Math.max(...values, 0) - Math.min(...values, 0)) * 0.12, 0.5);
  const min = Math.min(...values, 0) - pad;
  const max = Math.max(...values, 0) + pad;
  return {
    ...frame,
    plotW,
    plotH,
    min,
    max,
    y: (value) => frame.top + (max - value) / (max - min) * plotH,
    x: (index) => frame.left + (points.length <= 1 ? plotW / 2 : index / (points.length - 1) * plotW),
  };
}

function layoutFlowChart() {
  const wrap = document.querySelector("#national-team-panel .fear-chart-wrap");
  const points = chartState.flowWindow;
  if (!wrap || !points?.length) return;
  wrap.innerHTML = flowChart(points, Math.max(1, Math.round(wrap.clientWidth)), Math.max(1, Math.round(wrap.clientHeight)));
  syncChartPanelMetric(wrap.closest(".chart-panel"));
}

function flowChart(points, width, height) {
  const metrics = flowChartMetrics(points, width, height);
  const { left, right, top, plotW, plotH, x, y } = metrics;
  const ticks = flowTicks(metrics.min, metrics.max);
  const gap = plotW / points.length;
  const barW = Math.max(1, Math.min(14, gap * 0.62));
  const zero = y(0);
  const axisDate = (date) => date.slice(2);
  const middle = points[Math.floor((points.length - 1) / 2)];
  const middleLabel = width >= 420 ? `<text class="axis" x="${x(Math.floor((points.length - 1) / 2)).toFixed(1)}" y="${height - 3}" text-anchor="middle">${escapeHtml(axisDate(middle.date))}</text>` : "";
  return `<svg class="flow-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="国家队净买卖，横轴为时间，纵轴为亿元">
      ${ticks.map((tick) => `<line class="gridline" x1="${left}" x2="${left + plotW}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}"></line><text class="axis" x="${left - 6}" y="${y(tick).toFixed(1)}" text-anchor="end" dominant-baseline="middle">${formatYi(tick, Math.abs(tick) >= 100 ? 0 : 1).replace("+", "")}</text>`).join("")}
      <line class="zero" x1="${left}" x2="${left + plotW}" y1="${zero.toFixed(1)}" y2="${zero.toFixed(1)}"></line>
      ${points.map((point, index) => {
        const topY = Math.min(zero, y(point.value));
        const barH = Math.max(1, Math.abs(zero - y(point.value)));
        const tone = point.value > 0 ? "flow-buy" : point.value < 0 ? "flow-sell" : "flow-flat";
        return `<rect class="${tone}" x="${(x(index) - barW / 2).toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}"></rect>`;
      }).join("")}
      <line class="fear-crosshair" visibility="hidden" x1="${left}" x2="${left}" y1="${top}" y2="${top + plotH}"></line>
      <circle class="fear-hover" visibility="hidden" r="3"></circle>
      <text class="axis" x="${left}" y="${height - 3}">${escapeHtml(axisDate(points[0].date))}</text>
      ${middleLabel}
      <text class="axis" x="${width - right}" y="${height - 3}" text-anchor="end">${escapeHtml(axisDate(points.at(-1).date))}</text>
      <rect class="fear-hit" x="${left}" y="${top}" width="${plotW}" height="${plotH}"></rect>
    </svg>
    <div class="fear-tooltip" hidden></div>`;
}

function flowTicks(min, max) {
  const span = Math.max(max - min, 1);
  const raw = span / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / pow;
  const step = (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * pow;
  const ticks = [];
  for (let value = Math.ceil(min / step) * step; value <= max + step * 0.01; value += step) ticks.push(Number(value.toFixed(4)));
  if (min < 0 && max > 0 && !ticks.some((tick) => Math.abs(tick) < step / 50)) ticks.push(0);
  return [...new Set(ticks)].sort((left, right) => left - right);
}

function moveFearGreedCursor(event) {
  const svg = event.target.closest(".fear-chart");
  const points = chartState.fearGreedWindow;
  if (!svg || !points?.length || chartResize) { showFearGreedCursor(null); return; }
  const view = svg.viewBox.baseVal;
  if (!view.width || !view.height) return;
  const metrics = fearChartMetrics(points.length, view.width, view.height);
  const rect = svg.getBoundingClientRect();
  const viewX = (event.clientX - rect.left) / rect.width * metrics.width;
  if (viewX < metrics.left || viewX > metrics.left + metrics.plotW) { showFearGreedCursor(null); return; }
  const index = points.length === 1 ? 0 : Math.round((viewX - metrics.left) / metrics.plotW * (points.length - 1));
  showFearGreedCursor(points[index], index, metrics);
}

function showFearGreedCursor(point, index, metrics) {
  const readout = document.querySelector(".fear-readout");
  const note = document.querySelector(".fear-note");
  const mark = document.querySelector(".fear-gauge-mark");
  const crosshair = document.querySelector(".fear-crosshair");
  const hover = document.querySelector(".fear-hover");
  const tooltip = document.querySelector(".fear-tooltip");
  const latest = chartState.fearGreed?.latest;
  const shown = point || latest;
  if (!readout || !shown) return;
  readout.className = `fear-readout ${shown.band}`;
  readout.querySelector("strong").textContent = shown.value.toFixed(1);
  readout.querySelector("span").textContent = shown.label;
  readout.querySelector("time").textContent = shown.date;
  if (note) note.textContent = shown.note;
  if (mark) mark.style.left = `${Math.min(100, Math.max(0, shown.value))}%`;
  if (!crosshair || !hover || !tooltip) return;
  if (!point || !metrics) {
    crosshair.setAttribute("visibility", "hidden");
    hover.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
    return;
  }
  const x = metrics.x(index);
  const y = metrics.y(point.value);
  crosshair.setAttribute("x1", x.toFixed(1));
  crosshair.setAttribute("x2", x.toFixed(1));
  crosshair.setAttribute("y1", metrics.top);
  crosshair.setAttribute("y2", metrics.top + metrics.plotH);
  crosshair.removeAttribute("visibility");
  hover.setAttribute("cx", x.toFixed(1));
  hover.setAttribute("cy", y.toFixed(1));
  hover.removeAttribute("visibility");
  tooltip.hidden = false;
  tooltip.textContent = `${point.date}  ${point.value.toFixed(1)}  ${point.label}`;
  const wrap = tooltip.parentElement.getBoundingClientRect();
  const svg = tooltip.parentElement.querySelector(".fear-chart").getBoundingClientRect();
  const left = svg.left - wrap.left + (x / metrics.width) * svg.width + 12;
  tooltip.style.left = `${Math.min(left, wrap.width - tooltip.offsetWidth - 8)}px`;
  tooltip.style.top = `${Math.max(8, svg.top - wrap.top + (y / metrics.height) * svg.height - 28)}px`;
}

function fearGreedWindow(points, days) {
  if (!days || points.length === 0) return points;
  const end = Date.parse(`${points.at(-1).date}T00:00:00Z`);
  const start = end - days * 86_400_000;
  const windowed = points.filter((point) => Date.parse(`${point.date}T00:00:00Z`) >= start);
  return windowed.length > 0 ? windowed : points.slice(-1);
}

function fearGreedGauge(value) {
  const zones = [[10, "extreme-fear"], [20, "fear"], [20, "neutral"], [20, "greed"], [30, "extreme-greed"]];
  const position = Math.min(100, Math.max(0, value));
  return `<div class="fear-gauge" aria-hidden="true"><div class="fear-gauge-bar"><div class="fear-gauge-track">${zones.map(([size, name]) => `<span class="${name}" style="flex:${size}"></span>`).join("")}</div><span class="fear-gauge-mark" style="left:${position}%"></span></div><div class="fear-gauge-scale"><span>0</span><span>50</span><span>100</span></div></div>`;
}

function fearChartMetrics(count, width, height) {
  const frame = { width, height, left: 30, right: 8, top: 6, bottom: 16 };
  const plotW = Math.max(1, frame.width - frame.left - frame.right);
  const plotH = Math.max(1, frame.height - frame.top - frame.bottom);
  return {
    ...frame,
    plotW,
    plotH,
    y: (value) => frame.top + (100 - value) / 100 * plotH,
    x: (index) => frame.left + (count <= 1 ? plotW / 2 : index / (count - 1) * plotW),
  };
}

function layoutFearGreedChart() {
  const wrap = document.querySelector("#fear-greed-panel .fear-chart-wrap");
  const points = chartState.fearGreedWindow;
  if (!wrap || !points?.length) return;
  const width = Math.max(1, Math.round(wrap.clientWidth));
  const height = Math.max(1, Math.round(wrap.clientHeight));
  wrap.innerHTML = fearGreedChart(points, width, height);
  syncChartPanelMetric(wrap.closest(".chart-panel"));
}

function fearGreedChart(points, width, height) {
  if (points.length === 0) return "";
  const metrics = fearChartMetrics(points.length, width, height);
  const { left, right, top, plotW, plotH, x, y } = metrics;
  const zones = [[0, 10, "extreme-fear"], [10, 30, "fear"], [30, 50, "neutral"], [50, 70, "greed"], [70, 100, "extreme-greed"]];
  const ticks = [0, 25, 50, 75, 100];
  const line = points.map((point, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`).join("");
  const area = `${line}L${x(points.length - 1).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z`;
  const last = points.at(-1);
  const middle = points[Math.floor((points.length - 1) / 2)];
  const axisDate = (date) => date.slice(2);
  const middleLabel = width >= 420 ? `<text class="axis" x="${x(Math.floor((points.length - 1) / 2)).toFixed(1)}" y="${height - 3}" text-anchor="middle">${escapeHtml(axisDate(middle.date))}</text>` : "";
  return `<svg class="fear-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="恐贪指数，横轴为时间，纵轴为 0 到 100">
      ${zones.map(([from, to, name]) => `<rect class="zone ${name}" x="${left}" y="${y(to).toFixed(1)}" width="${plotW}" height="${(y(from) - y(to)).toFixed(1)}"></rect>`).join("")}
      ${ticks.map((tick) => `<line class="gridline" x1="${left}" x2="${left + plotW}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}"></line><text class="axis" x="${left - 6}" y="${y(tick).toFixed(1)}" text-anchor="end" dominant-baseline="middle">${tick}</text>`).join("")}
      <path class="fear-area" d="${area}"></path>
      <path class="fear-line" d="${line}"></path>
      <line class="fear-crosshair" visibility="hidden" x1="${left}" x2="${left}" y1="${top}" y2="${top + plotH}"></line>
      <circle class="fear-hover" visibility="hidden" r="3"></circle>
      <circle class="fear-dot" cx="${x(points.length - 1).toFixed(1)}" cy="${y(last.value).toFixed(1)}" r="2.5"></circle>
      <text class="axis" x="${left}" y="${height - 3}">${escapeHtml(axisDate(points[0].date))}</text>
      ${middleLabel}
      <text class="axis" x="${width - right}" y="${height - 3}" text-anchor="end">${escapeHtml(axisDate(last.date))}</text>
      <rect class="fear-hit" x="${left}" y="${top}" width="${plotW}" height="${plotH}"></rect>
    </svg>
    <div class="fear-tooltip" hidden></div>`;
}

function moveEquityCursor(event) {
  const svg = event.target.closest(".equity-chart");
  const points = chartState.equityWindow;
  if (!svg || !points?.length || chartResize) { showEquityCursor(null); return; }
  const view = svg.viewBox.baseVal;
  if (!view.width || !view.height) return;
  const metrics = equityChartMetrics(points, view.width, view.height);
  const rect = svg.getBoundingClientRect();
  const viewX = (event.clientX - rect.left) / rect.width * metrics.width;
  if (viewX < metrics.left || viewX > metrics.left + metrics.plotW) { showEquityCursor(null); return; }
  const index = points.length === 1 ? 0 : Math.round((viewX - metrics.left) / metrics.plotW * (points.length - 1));
  showEquityCursor(points[index], index, metrics);
}

function showEquityCursor(point, index, metrics) {
  const panel = document.querySelector("#equity-bond-panel");
  const readout = panel?.querySelector(".equity-readout");
  const note = panel?.querySelector(".equity-note");
  const crosshair = panel?.querySelector(".fear-crosshair");
  const hover = panel?.querySelector(".fear-hover");
  const tooltip = panel?.querySelector(".fear-tooltip");
  const latest = chartState.equityBond?.latest;
  const bands = chartState.equityBond?.bands || [];
  const shown = point || latest;
  if (!readout || !shown) return;
  const band = equityBandAt(bands, shown.value);
  const bandId = point ? (band?.id || "outside") : latest.band;
  const label = point ? (band?.label || "区间外") : latest.label;
  readout.className = `fear-readout equity-readout ${bandId}`;
  readout.querySelector("strong").textContent = `${shown.value.toFixed(2)}%`;
  readout.querySelector("span").textContent = label;
  readout.querySelector("em").textContent = point
    ? (point.mean == null ? "" : `滚动均值 ${point.mean.toFixed(2)}%`)
    : (latest.percentile == null ? "" : `近10年分位 ${latest.percentile.toFixed(1)}%`);
  readout.querySelector("time").textContent = shown.date;
  if (note) note.textContent = point ? (band?.note || "当前风险溢价落在平台温度带之外。") : latest.note;
  if (!crosshair || !hover || !tooltip) return;
  if (!point || !metrics) {
    crosshair.setAttribute("visibility", "hidden");
    hover.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
    return;
  }
  const x = metrics.x(index);
  const y = metrics.y(point.value);
  crosshair.setAttribute("x1", x.toFixed(1));
  crosshair.setAttribute("x2", x.toFixed(1));
  crosshair.setAttribute("y1", metrics.top);
  crosshair.setAttribute("y2", metrics.top + metrics.plotH);
  crosshair.removeAttribute("visibility");
  hover.setAttribute("cx", x.toFixed(1));
  hover.setAttribute("cy", y.toFixed(1));
  hover.removeAttribute("visibility");
  tooltip.hidden = false;
  tooltip.textContent = `${point.date}  ${point.value.toFixed(2)}%  ${label}`;
  const wrap = tooltip.parentElement.getBoundingClientRect();
  const svg = tooltip.parentElement.querySelector(".equity-chart").getBoundingClientRect();
  const left = svg.left - wrap.left + (x / metrics.width) * svg.width + 12;
  tooltip.style.left = `${Math.min(left, wrap.width - tooltip.offsetWidth - 8)}px`;
  tooltip.style.top = `${Math.max(8, svg.top - wrap.top + (y / metrics.height) * svg.height - 28)}px`;
}

function equityBandAt(bands, value) {
  return bands.find((band) => value >= band.low && value <= band.high) || null;
}

function equityChartMetrics(points, width, height) {
  const values = points.flatMap((point) => point.mean == null ? [point.value] : [point.value, point.mean]);
  const frame = { width, height, left: 36, right: 8, top: 8, bottom: 16 };
  const plotW = Math.max(1, frame.width - frame.left - frame.right);
  const plotH = Math.max(1, frame.height - frame.top - frame.bottom);
  const span = Math.max(...values) - Math.min(...values);
  const pad = Math.max(span * 0.08, 0.05);
  const min = Math.min(...values) - pad;
  const max = Math.max(...values) + pad;
  return {
    ...frame,
    plotW,
    plotH,
    min,
    max,
    y: (value) => frame.top + (max - value) / (max - min) * plotH,
    x: (index) => frame.left + (points.length <= 1 ? plotW / 2 : index / (points.length - 1) * plotW),
  };
}

function layoutEquityBondChart() {
  const wrap = document.querySelector("#equity-bond-panel .fear-chart-wrap");
  const points = chartState.equityWindow;
  if (!wrap || !points?.length) return;
  wrap.innerHTML = equityChart(points, chartState.equityBond?.bands || [], Math.max(1, Math.round(wrap.clientWidth)), Math.max(1, Math.round(wrap.clientHeight)));
  syncChartPanelMetric(wrap.closest(".chart-panel"));
}

function equityChart(points, bands, width, height) {
  const metrics = equityChartMetrics(points, width, height);
  const { left, right, top, plotW, plotH, min, max, x, y } = metrics;
  const ticks = flowTicks(min, max);
  const line = points.map((point, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`).join("");
  const mean = equityMeanPath(points, x, y);
  const last = points.at(-1);
  const middle = points[Math.floor((points.length - 1) / 2)];
  const axisDate = (date) => date.slice(2);
  const middleLabel = width >= 420 ? `<text class="axis" x="${x(Math.floor((points.length - 1) / 2)).toFixed(1)}" y="${height - 3}" text-anchor="middle">${escapeHtml(axisDate(middle.date))}</text>` : "";
  const zones = bands.map((band) => {
    const topY = Math.min(y(band.high), y(band.low));
    const zoneH = Math.abs(y(band.low) - y(band.high));
    return `<rect class="zone ${band.id}" x="${left}" y="${topY.toFixed(1)}" width="${plotW}" height="${zoneH.toFixed(1)}"></rect>`;
  }).join("");
  return `<svg class="equity-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="股债性价比，横轴为时间，纵轴为风险溢价百分比">
      ${zones}
      ${ticks.map((tick) => `<line class="gridline" x1="${left}" x2="${left + plotW}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}"></line><text class="axis" x="${left - 6}" y="${y(tick).toFixed(1)}" text-anchor="end" dominant-baseline="middle">${tick.toFixed(Math.abs(tick) >= 10 ? 0 : 1)}</text>`).join("")}
      ${mean ? `<path class="equity-mean" d="${mean}"></path>` : ""}
      <path class="equity-line" d="${line}"></path>
      <line class="fear-crosshair" visibility="hidden" x1="${left}" x2="${left}" y1="${top}" y2="${top + plotH}"></line>
      <circle class="fear-hover" visibility="hidden" r="3"></circle>
      <circle class="equity-dot" cx="${x(points.length - 1).toFixed(1)}" cy="${y(last.value).toFixed(1)}" r="2.5"></circle>
      <text class="axis" x="${left}" y="${height - 3}">${escapeHtml(axisDate(points[0].date))}</text>
      ${middleLabel}
      <text class="axis" x="${width - right}" y="${height - 3}" text-anchor="end">${escapeHtml(axisDate(last.date))}</text>
      <rect class="fear-hit" x="${left}" y="${top}" width="${plotW}" height="${plotH}"></rect>
    </svg>
    <div class="fear-tooltip" hidden></div>`;
}

function equityMeanPath(points, x, y) {
  let path = "";
  let drawing = false;
  points.forEach((point, index) => {
    if (point.mean == null) { drawing = false; return; }
    path += `${drawing ? "L" : "M"}${x(index).toFixed(1)},${y(point.mean).toFixed(1)}`;
    drawing = true;
  });
  return path;
}

function updateTaskList(element, markup) {
  if (taskMarkup.get(element) === markup) return;
  const focused = document.activeElement;
  const key = element.contains(focused) && Object.keys(focused.dataset).find((name) => focused.dataset[name]);
  element.innerHTML = markup;
  taskMarkup.set(element, markup);
  if (key) {
    const buttons = [...element.querySelectorAll("button:not(:disabled)")];
    (buttons.find((button) => button.dataset[key] === focused.dataset[key])
      ?? buttons.find((button) => button.dataset.selectTask === focused.dataset[key]))?.focus({ preventScroll: true });
  }
}

function renderDashboard(data) {
  if (state.selectedTask && !data.tasks.some((task) => task.task === state.selectedTask)) state.selectedTask = null;
  const selectedTask = data.tasks.find((task) => task.task === state.selectedTask) ?? null;
  const runningCount = data.tasks.filter((task) => task.running).length;
  const liveCount = document.querySelector("#task-live-count");
  const liveLabel = runningCount ? `${runningCount} 项运行中` : "";
  if (liveCount.textContent !== liveLabel) liveCount.textContent = liveLabel;
  liveCount.hidden = runningCount === 0;
  document.querySelector("#nav-task-count").textContent = String(data.tasks.length);
  document.querySelector("[data-view-target='tasks']").title = `定时任务 · ${data.tasks.length}`;
  document.querySelector("#recent-runs-label").textContent = selectedTask ? `${selectedTask.title} · 运行记录` : "最近运行";
  document.querySelector("#view-all-runs").hidden = !selectedTask;
  elements.traceLink.href = data.agent.phoenixUrl;
  setRadarPhoenixUrl(data.agent.phoenixUrl);

  updateTaskList(elements.tasks, data.tasks.map((task) => {
    const pending = state.pendingTaskRuns.get(task.task);
    if (pending && (task.running || (task.latest && task.latest.id !== pending.previousId))) {
      state.pendingTaskRuns.delete(task.task);
    }
    const starting = state.pendingTaskRuns.has(task.task);
    const run = task.running || task.latest;
    const status = task.running ? "running" : starting ? "starting" : run?.status || "idle";
    const selected = task.task === state.selectedTask;
    const id = escapeHtml(task.task);
    const timestamp = run ? formatDate(run.startedAt) : null;
    const scheduleParts = task.schedule.split(" · ");
    const timezone = scheduleParts.pop();
    const schedule = scheduleParts.join(" · ");
    return `
      <article class="task-card ${escapeHtml(status)} ${selected ? "selected" : ""}">
        <div class="task-title-row">
          <button class="task-title-button" data-select-task="${id}" type="button" aria-pressed="${selected}" aria-controls="task-history" title="查看运行记录">${escapeHtml(task.title)}</button>
          <span class="task-status ${escapeHtml(status)}">${statusLabel(status)}</span>
        </div>
        <p class="task-schedule"><svg class="icon" aria-hidden="true"><use href="#i-clock"/></svg><span>${escapeHtml(schedule)}</span><small>${escapeHtml(timezone)}</small></p>
        <div class="task-facts">${timestamp ? `<span>${task.running ? "开始于" : "上次运行"} <time datetime="${escapeHtml(run.startedAt)}">${escapeHtml(timestamp)}</time></span>` : ""}${run?.durationMs != null ? `<span>${formatDuration(run.durationMs)}</span>` : ""}</div>
        <div class="task-actions">
          <button class="run-now" data-run-task="${id}" type="button" ${task.running || starting ? "disabled" : ""}>立即运行</button>
          <button class="edit-task" data-edit-task="${id}" type="button">配置</button>
        </div>
      </article>`;
  }).join("") || '<p class="task-empty">还没有研究任务。</p>');

  const visibleRuns = selectedTask ? selectedTask.runs ?? [] : data.recentRuns;
  updateTaskList(elements.recentRuns, visibleRuns.length ? visibleRuns.map((run) => `
    <button class="run-row ${escapeHtml(run.status)}" type="button" data-run-id="${escapeHtml(run.id)}">
      <span class="run-state ${escapeHtml(run.status)}" aria-hidden="true"></span>
      <span class="run-name">
        <strong>${escapeHtml(taskShortName(run.task))}</strong>
        <small><time datetime="${escapeHtml(run.startedAt)}">${escapeHtml(formatDate(run.startedAt))}</time><span>${escapeHtml(modeLabel(run.mode))}</span></small>
      </span>
      <span class="run-meta">
        <span class="task-status ${escapeHtml(run.status)}">${statusLabel(run.status)}</span>
        ${run.durationMs != null ? `<span class="run-duration">${formatDuration(run.durationMs)}</span>` : ""}
      </span>
      <span class="run-open-arrow" aria-hidden="true">›</span>
    </button>
  `).join("") : '<p class="task-empty">任务运行后，记录会出现在这里。</p>');

  const capabilities = [
    ["Pi 对话", true],
    ["任务记忆", true],
    [`Skills × ${data.agent.skillCount}`, data.agent.skillCount > 0],
    [`MCP × ${data.agent.mcpCount}`, data.agent.mcpCount > 0],
    [`工具 × ${data.agent.toolCount}`, data.agent.toolCount > 0],
    ["本地 Trace", true],
  ];
  elements.capabilities.innerHTML = capabilities
    .map(([label, active]) => `<span class="capability ${active ? "active" : ""}">${escapeHtml(label)}</span>`)
    .join("");
}

function notificationStatus(status) {
  const label = document.querySelector("#notification-permission-status");
  label.textContent = status === "authorized" ? "Mac 通知已开启" : status === "denied" ? "Mac 通知被系统关闭" : "允许 Mac 通知，及时接收风险提醒";
  document.querySelector("#notification-permission").hidden = status === "authorized";
  document.querySelector("#notification-permission").textContent = status === "denied" ? "系统设置" : "开启通知";
}

function channelBadges(deliveries) {
  if (!deliveries.length) return '<span class="delivery-badge">已存本地</span>';
  const groups = new Map();
  for (const item of deliveries) {
    const name = item.channel === "macos" ? "Mac" : item.channel.startsWith("feishu") ? "飞书" : item.channel === "wechat-work" ? "企业微信" : item.channel;
    const old = groups.get(name);
    groups.set(name, { count: (old?.count || 0) + 1, failed: item.status !== "sent" || old?.failed });
  }
  return [...groups].map(([name, value]) => `<span class="delivery-badge ${value.failed ? "failed" : "sent"}">${escapeHtml(name)}${value.count > 1 ? ` ×${value.count}` : ""} · ${value.failed ? "未投递" : "已投递"}</span>`).join("");
}

async function loadNotifications() {
  try {
    const response = await fetch("/api/notifications");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    document.querySelector("#notification-count").textContent = String(data.unreadCount);
    document.querySelector("#notification-count").title = `${data.unreadCount} 条未读消息`;
    document.querySelector("#notification-indicator").hidden = data.unreadCount === 0;
    if (!data.macosEnabled) {
      document.querySelector("#notification-permission-status").textContent = "Mac 通知已在本地配置中停用";
      document.querySelector("#notification-permission").hidden = true;
    }
    elements.notifications.innerHTML = data.messages.length ? data.messages.map((item) => `
      <button class="notification-card ${escapeHtml(item.severity)} ${item.readAt ? "" : "unread"}" data-notification-id="${escapeHtml(item.id)}" type="button">
        <span class="notification-card-meta"><span class="notification-severity">${({ critical: "高优先级", warning: "需要关注", info: "研究更新" })[item.severity] || "消息"}</span><time datetime="${escapeHtml(item.createdAt)}">${relativeTime(item.createdAt)}</time></span>
        <strong>${escapeHtml(item.title.replace(/^Livermore\s*/, ""))}</strong>
        <span class="notification-preview">${escapeHtml(item.preview)}</span>
        <span class="delivery-badges">${channelBadges(item.deliveries)}</span>
      </button>`).join("") : '<div class="inbox-empty"><strong>还没有推送消息</strong><p>任务完成或发现风险后，摘要会保存在这里，并推送到已启用的渠道。</p></div>';
    elements.notifications.querySelectorAll("[data-notification-id]").forEach((button) => button.addEventListener("click", () => openNotification(button.dataset.notificationId)));
  } catch (error) { console.error("消息读取失败", error); }
}

async function openNotification(id) {
  try {
    const response = await fetch(`/api/notifications/${encodeURIComponent(id)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const message = await response.json();
    const acknowledged = await fetch(`/api/notifications/${encodeURIComponent(id)}/read`, { method: "POST" });
    if (!acknowledged.ok) throw new Error("已读状态保存失败");
    await loadNotifications();
    if (message.runId) {
      if (elements.notificationDialog.open) elements.notificationDialog.close();
      await openRun(message.runId);
      return;
    }
    showNotificationMessage(message);
  } catch (error) {
    showNotificationMessage(null, error.message);
  }
}

function showNotificationMessage(message, error) {
  document.querySelector("#notification-title").textContent = message?.title || "消息读取失败";
  document.querySelector("#notification-meta").innerHTML = message
    ? `<span>${escapeHtml(formatDate(message.createdAt))}</span>${channelBadges(message.deliveries)}`
    : "";
  document.querySelector("#notification-body").innerHTML = message
    ? renderReportMarkdown(message.body)
    : `<p>${escapeHtml(`消息读取失败：${error}`)}</p>`;
  if (!elements.notificationDialog.open) elements.notificationDialog.showModal();
}

async function openTaskConfig(task) {
  if (elements.taskConfigDialog.open) return;
  try {
    const response = await fetch(task ? `/api/tasks/${encodeURIComponent(task)}/config` : "/api/tasks/template");
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
    state.taskConfig = value;
    state.taskConfigDirty = false;
    document.querySelector("#task-config-title").textContent = task ? value.title : "新增研究任务";
    document.querySelector("#task-name-field").hidden = !value.custom;
    document.querySelector("#task-name").required = Boolean(value.custom);
    document.querySelector("#task-name").value = value.custom ? value.title : "";
    document.querySelector("#delete-custom-task").hidden = !value.custom || !value.task;
    document.querySelector("#save-task-config").textContent = task ? "保存配置" : "创建研究任务";
    document.querySelector("#task-enabled").checked = value.enabled;
    document.querySelector("#task-timezone").value = value.timezone;
    document.querySelector("#task-prompt").value = value.prompt;
    document.querySelector("#task-config-error").textContent = value.schedulerEnabled ? "" : "全局调度已停用。需在 .env 中启用 TASK_SCHEDULER_ENABLED 后重启服务。";
    document.querySelector("#task-prompt-help").textContent = task === "custom-21785cf3-2890-4617-8797-452ff087cf23"
      ? "可随时试运行，自动提供标的、日线和上期报告。保留模板中的登记表可自动计分，同一基准日同版本只记一次。"
      : value.custom ? "独立研究 Agent 可调用已安装的只读 Skills 和工具。支持 {{localNow}}、{{timezone}}、{{nowIso}}、{{mode}}；默认不启用定时，可先手动运行验证。" : task === "portfolio-risk-check"
      ? "系统先检查行情与风险线，再由模型解释风险和资讯。方向判断请查看持仓投研跟踪。"
      : "运行时变量：{{sources}} 来源（必须保留）、{{localNow}} 本地时间、{{timezone}} 时区、{{nowIso}} UTC 时间、{{mode}} 模式。";
    document.querySelector("#task-times-label").textContent = value.modes.length > 1 ? "运行时间与模式" : "运行时间";
    document.querySelector("#task-weekdays").innerHTML = ["一", "二", "三", "四", "五", "六", "日"].map((day, index) => `<label><input type="checkbox" value="${index + 1}" ${value.weekdays.includes(index + 1) ? "checked" : ""}><span>${day}</span></label>`).join("");
    document.querySelector("#task-times").replaceChildren();
    for (const item of value.times) appendTaskTime(item.time, item.mode);
    elements.taskConfigDialog.showModal();
  } catch (error) { showToast(`任务配置读取失败：${error.message}`); }
}

function openNewTaskConfig() { return openTaskConfig(null); }

async function deleteCustomTask() {
  const config = state.taskConfig;
  if (!config?.custom || !config.task || !confirm(`删除“${config.title}”并停止后续定时运行？已有报告与运行记录会保留，已开始的任务仍可完成。`)) return;
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(config.task)}`, { method: "DELETE" });
    if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`);
    state.taskConfigDirty = false; elements.taskConfigDialog.close(); state.taskConfig = null;
    showToast("研究任务已删除，历史报告已保留"); await loadDashboard();
  } catch (error) { document.querySelector("#task-config-error").textContent = error.message; }
}

function appendTaskTime(time, mode) {
  const modes = state.taskConfig?.modes || [];
  const showMode = modes.length > 1;
  const resolved = modes.includes(mode) ? mode : (modes[0] || "research");
  const row = document.createElement("div");
  row.className = showMode ? "task-time-row" : "task-time-row time-only";
  const modeControl = showMode
    ? `<select aria-label="运行模式">${modes.map((item) => `<option value="${escapeHtml(item)}" ${item === resolved ? "selected" : ""}>${escapeHtml(modeLabel(item))}</option>`).join("")}</select>`
    : `<input type="hidden" value="${escapeHtml(resolved)}">`;
  row.innerHTML = `<input type="time" aria-label="运行时间" required value="${escapeHtml(time)}">${modeControl}<button type="button" aria-label="删除运行时间">×</button>`;
  row.querySelector("button").addEventListener("click", () => { row.remove(); state.taskConfigDirty = true; });
  document.querySelector("#task-times").append(row);
}

function closeTaskConfig() {
  if (state.taskConfigDirty && !confirm("放弃尚未保存的任务配置？")) return;
  elements.taskConfigDialog.close(); state.taskConfig = null; state.taskConfigDirty = false;
}

async function saveTaskConfig(event) {
  event.preventDefault();
  const config = state.taskConfig;
  if (!config) return;
  const save = document.querySelector("#save-task-config"); save.disabled = true;
  try {
    const payload = { revision: config.revision, enabled: document.querySelector("#task-enabled").checked, timezone: document.querySelector("#task-timezone").value.trim(), prompt: document.querySelector("#task-prompt").value,
      weekdays: [...document.querySelectorAll("#task-weekdays input:checked")].map((input) => Number(input.value)),
      times: [...document.querySelectorAll(".task-time-row")].map((row) => ({ time: row.querySelector("input").value, mode: row.querySelector("select")?.value || row.querySelector("input[type=hidden]")?.value })) };
    payload.title = document.querySelector("#task-name").value.trim();
    const response = await fetch(config.task ? `/api/tasks/${encodeURIComponent(config.task)}/config` : "/api/tasks", { method: config.task ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    state.taskConfigDirty = false; elements.taskConfigDialog.close(); state.taskConfig = null;
    showToast("配置已保存，下次运行使用新 Prompt 与计划"); await loadDashboard();
  } catch (error) { document.querySelector("#task-config-error").textContent = error.message; }
  finally { save.disabled = false; }
}

let historyMenuId = "";

function closeHistoryMenu() {
  historyMenuId = "";
  const menu = document.querySelector("#history-menu");
  if (menu) menu.hidden = true;
  document.querySelectorAll(".history-row.menu-open").forEach((row) => row.classList.remove("menu-open"));
}

function openHistoryMenu(button) {
  closeHistoryMenu();
  historyMenuId = button.dataset.chatMenu || "";
  const menu = document.querySelector("#history-menu");
  const row = button.closest(".history-row");
  row?.classList.add("menu-open");
  const rect = button.getBoundingClientRect();
  menu.hidden = false;
  const menuRect = menu.getBoundingClientRect();
  menu.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - menuRect.height - 8)}px`;
  menu.style.left = `${Math.max(8, Math.min(rect.right - menuRect.width, window.innerWidth - menuRect.width - 8))}px`;
}

function renderChatHistory() {
  const query = state.chatQuery.trim().toLowerCase();
  const chats = state.chats.filter((item) => !query || item.title.toLowerCase().includes(query));
  closeHistoryMenu();
  document.querySelector("#chat-history-list").innerHTML = chats.length ? chats.map((item) => {
    const status = item.status === "running" ? "生成中" : item.status === "error" || item.status === "interrupted" ? "未完成" : "";
    return `<div class="history-row ${item.id === state.sessionId ? "selected" : ""}"><button class="history-open" type="button" data-chat-id="${escapeHtml(item.id)}" title="${escapeHtml(`${item.title} · ${relativeTime(item.updatedAt)}${status ? ` · ${status}` : ""}`)}"><span>${escapeHtml(item.title)}</span></button><button class="history-more" type="button" data-chat-menu="${escapeHtml(item.id)}" aria-label="会话操作：${escapeHtml(item.title)}" aria-haspopup="menu"><svg class="icon"><use href="#i-more"/></svg></button></div>`;
  }).join("") : `<p class="history-empty">${query ? "没有匹配的对话" : "对话会自动保存在这里。"}</p>`;
}

async function loadChatHistory(more = false) {
  try {
    const response = await fetch(`/api/chat/sessions?offset=${more ? state.chats.length : 0}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    state.chats = more ? [...state.chats, ...data.sessions.filter((item) => !state.chats.some((existing) => existing.id === item.id))] : data.sessions;
    document.querySelector("#more-chats").hidden = data.sessions.length < 100;
    renderChatHistory();
  } catch (error) { console.error("历史会话读取失败", error); }
}

async function restoreConversation() {
  await loadChatHistory();
  if (state.sessionId) await openChat(state.sessionId);
}

function chatFailureText(error) {
  if (!error) return "";
  if (/abort/i.test(error) || /中断/.test(error)) return "已中断本次回答。";
  return `对话没有完成：${error}`;
}

async function waitForChatIdle(id) {
  if (!id) return;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`/api/chat/sessions/${encodeURIComponent(id)}`);
      if (!response.ok) return;
      const data = await response.json();
      if (!data.busy) return;
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

async function openChat(id) {
  if (state.sending || state.switchingChat) { showToast("请等待当前对话操作完成后再切换"); return; }
  state.switchingChat = true;
  try {
    const response = await fetch(`/api/chat/sessions/${encodeURIComponent(id)}`);
    if (!response.ok) {
      if (response.status === 404 && state.sessionId === id) { state.sessionId = ""; localStorage.removeItem("livermore.sessionId"); }
      throw new Error((await response.json()).error || `HTTP ${response.status}`);
    }
    const data = await response.json();
    state.sessionId = data.id; localStorage.setItem("livermore.sessionId", data.id);
    elements.messages.replaceChildren(elements.welcome); elements.welcome.hidden = data.messages.length > 0;
    for (const message of data.messages) {
      const failure = chatFailureText(message.error);
      appendMessage(message.role, message.text ? (failure ? `${message.text}\n\n${failure}` : message.text) : (failure || message.text), {
        source: message.text,
        blocks: message.blocks && (failure ? [...message.blocks, { type: "markdown", text: failure }] : message.blocks),
        thinking: message.thinking,
        tools: message.tools,
        durationMs: message.durationMs,
      });
    }
    if (data.error && !data.messages.some((message) => message.error === data.error)) appendMessage("assistant", chatFailureText(data.error));
    document.querySelector("#chat-session-title").textContent = data.title;
    await setView("chat"); await loadChatHistory(); scrollMessages();
  } catch (error) { showToast(`历史会话读取失败：${error.message}`); }
  finally { state.switchingChat = false; }
}

async function deleteChat(id) {
  if (state.sending || state.switchingChat) { showToast("请等待当前对话操作完成后再删除"); return; }
  const title = state.chats.find((item) => item.id === id)?.title || "此会话";
  if (!confirm(`删除“${title}”及其全部对话消息？此操作不可恢复。`)) return;
  try {
    const response = await fetch(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`);
    if (state.sessionId === id) newConversation();
    await loadChatHistory(); showToast("会话已删除");
  } catch (error) { showToast(`删除失败：${error.message}`); }
}

async function saveAtrMultiplier() {
  const input = document.querySelector("#atr-stop-multiplier");
  const value = Number(input.value);
  if (!Number.isFinite(value) || value <= 0 || value > 20) {
    showToast("ATR 倍数需要大于 0，且不超过 20");
    return;
  }
  input.disabled = true;
  try {
    const response = await fetch("/api/portfolio/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ atrStopMultiplier: value }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    input.value = String(result.atrStopMultiplier);
    showToast("ATR 倍数已保存，下次巡检按新倍数重算止损");
  } catch (error) {
    showToast(`ATR 倍数保存失败：${error.message}`);
  } finally {
    input.disabled = false;
  }
}

async function openPortfolio() {
  await setView("portfolio");
}

function renderIntradayCell(symbol) {
  const trend = state.trends?.[symbol];
  if (!trend) return `<span class="spark-pending" aria-hidden="true">…</span>`;
  if (trend.intraday) return renderIntradaySpark(trend.intraday, { width: 88, height: 26 });
  const note = trend.intradayNote || trend.error || "暂无分时";
  return `<span class="spark-empty" title="${escapeHtml(note)}">—</span>`;
}

function renderTrend(position) {
  if (!state.trends) return `<span class="trend-pending">读取中</span>`;
  return renderTrendCell(state.trends[position.symbol]);
}

function renderTrendCell(trend) {
  if (!trend?.direction || trend.error) return "—";
  const labels = trendLabels(trend);
  const ma5Label = ({ above: "站上5日", below: "5日压制" })[trend.ma5Position];
  if (ma5Label) labels.push(ma5Label);
  return `<span class="trend-${trend.direction}">${labels.join("<br>")}</span>`;
}

function trendLabels({ direction, reversal }) {
  const label = ({ up: "上升", down: "下降", flat: "震荡" })[direction] || "—";
  const reversalLabel = ({ strong: "强势反转", weak: "弱势反转" })[reversal];
  return reversalLabel ? [label, reversalLabel] : [label];
}

function trendDisplayCode(symbol) {
  return symbol.replace(/^(?:US|SH|SZ|HK|BJ)(?:[.:-]|(?=\d+$))|[.:-](?:US|SH|SZ|HK|BJ)$/g, "");
}

function indicesLoadingCell() {
  return `<span class="cell-loading" aria-busy="true"><span class="btn-spinner" aria-hidden="true"></span></span>`;
}

const INDEX_FLOW_CACHE_KEY = "livermore.indexFundFlows";

function loadIndexFundFlowCache() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(INDEX_FLOW_CACHE_KEY) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function rememberIndexFundFlow(symbol, value) {
  if (value == null || !Number.isFinite(value)) return;
  state.indexFundFlows[symbol] = value;
  try {
    sessionStorage.setItem(INDEX_FLOW_CACHE_KEY, JSON.stringify(state.indexFundFlows));
  } catch {
    /* ignore quota */
  }
}

function mergeIndexMainFlow(index) {
  if (index.mainNetInflow != null) return index;
  const cached = state.indexFundFlows?.[index.symbol];
  if (cached == null) return index;
  return { ...index, mainNetInflow: cached };
}

function renderIndicesRow(index, { flowPending = false, sparkPending = false } = {}) {
  const merged = mergeIndexMainFlow(index);
  const flowCell = flowPending && !merged.error && merged.mainNetInflow == null
    ? indicesLoadingCell()
    : renderMainFlow(merged);
  const sparkCell = index.error
    ? `<span class="spark-empty" title="${escapeHtml(index.error)}">—</span>`
    : sparkPending
      ? indicesLoadingCell()
      : index.intraday
        ? renderIntradaySpark(index.intraday)
        : `<span class="spark-empty" title="${escapeHtml(index.intradayNote || "暂无分时")}">—</span>`;
  return `
      <tr data-index-symbol="${escapeHtml(index.symbol)}">
        <td>
          <button type="button" class="trend-link" data-trend-symbol="${escapeHtml(index.symbol)}" data-trend-name="${escapeHtml(index.name)}">
            <strong>${escapeHtml(index.name)}</strong>
          </button>
          <small>${escapeHtml(index.market)} · ${escapeHtml(trendDisplayCode(index.symbol))}</small>
        </td>
        <td class="num">${index.error ? `<span title="${escapeHtml(index.error)}">暂不可用</span>` : formatPrice(index.latest, 2)}</td>
        <td class="num ${changeClass(index.dayChangePct)}">${formatChange(index.dayChangePct)}</td>
        <td class="num" data-label="成交额">${formatMoneyAmount(index.turnover)}</td>
        <td class="num col-flow ${changeClass(merged.mainNetInflow)}" data-label="主力净流入">${flowCell}</td>
        <td class="col-intraday" data-label="分时">${sparkCell}</td>
        <td>${renderTrendCell(index)}</td>
      </tr>`;
}

function paintIndicesTable(indices, options = {}) {
  elements.indicesRows.innerHTML = indices.map((index) => renderIndicesRow(index, options)).join("");
}

function patchIndexRow(symbol, patch) {
  const row = elements.indicesRows.querySelector(`tr[data-index-symbol="${CSS.escape(symbol)}"]`);
  if (!row) return;
  if (patch.mainNetInflow !== undefined) {
    const value = patch.mainNetInflow;
    if (value != null && Number.isFinite(value)) rememberIndexFundFlow(symbol, value);
    const shown = value ?? state.indexFundFlows?.[symbol] ?? null;
    const cell = row.querySelector("td.col-flow");
    if (cell) {
      cell.className = `num col-flow ${changeClass(shown)}`;
      cell.innerHTML = renderMainFlow({ mainNetInflow: shown });
    }
  }
  if (patch.intraday !== undefined || patch.intradayNote !== undefined) {
    const cell = row.querySelector("td.col-intraday");
    if (!cell) return;
    if (patch.intraday) cell.innerHTML = renderIntradaySpark(patch.intraday);
    else cell.innerHTML = `<span class="spark-empty" title="${escapeHtml(patch.intradayNote || "暂无分时")}">—</span>`;
  }
}

async function loadMarketIndices() {
  const button = document.querySelector("#refresh-indices");
  if (button.disabled) return;
  const status = document.querySelector("#indices-load-status");
  button.disabled = true;
  status.hidden = false;
  status.textContent = "正在读取指数日 K…";
  const refreshing = button.dataset.refreshing === "1";
  try {
    const response = await fetch(`/api/indices${refreshing ? "?refresh=1" : ""}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { indices } = await response.json();
    paintIndicesTable(indices, { flowPending: true, sparkPending: true });
    status.hidden = true;
    const flowTask = fetch("/api/indices/fund-flow").then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    });
    const sparkTask = fetch("/api/indices/intraday").then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    });
    const applyIndexFlows = (flows) => {
      const map = new Map((flows || []).map((item) => [item.symbol, item.mainNetInflow]));
      elements.indicesRows.querySelectorAll("tr[data-index-symbol]").forEach((row) => {
        const symbol = row.dataset.indexSymbol;
        if (!symbol) return;
        if (!map.has(symbol)) return;
        const value = map.get(symbol);
        if (value == null) return;
        patchIndexRow(symbol, { mainNetInflow: value });
      });
    };
    flowTask.then(({ flows }) => applyIndexFlows(flows)).catch(() => {
      elements.indicesRows.querySelectorAll("tr[data-index-symbol]").forEach((row) => {
        const symbol = row.dataset.indexSymbol;
        if (!symbol || state.indexFundFlows?.[symbol] == null) return;
        patchIndexRow(symbol, { mainNetInflow: state.indexFundFlows[symbol] });
      });
    });
    sparkTask.then(({ sparks }) => {
      for (const item of sparks || []) patchIndexRow(item.symbol, { intraday: item.intraday, intradayNote: item.intradayNote });
    }).catch(() => {
      elements.indicesRows.querySelectorAll("td.col-intraday .cell-loading").forEach((slot) => { slot.outerHTML = `<span class="spark-empty">—</span>`; });
    });
    await Promise.allSettled([flowTask, sparkTask]);
  } catch (error) {
    status.textContent = `指数读取失败（${error.message}），请刷新重试。`;
  } finally {
    button.disabled = false;
    delete button.dataset.refreshing;
  }
}

async function loadHoldingTrends() {
  try {
    const response = await fetch("/api/portfolio/trends");
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    state.trends = Object.fromEntries((result.trends || []).map((item) => [item.symbol, item]));
  } catch (error) {
    state.trends = Object.fromEntries(state.positions.map((position) => [position.symbol, { error: error.message }]));
    showToast(`趋势读取失败：${error.message}`);
  }
  if (state.view === "portfolio") renderPortfolio(state.positions);
}

async function openTrend(symbol, name, ktype = "1d", source = "portfolio") {
  state.trendSource = source;
  clearTrendChart();
  const request = new AbortController();
  state.trendRequest = request;
  state.trendSymbol = symbol;
  const code = trendDisplayCode(symbol);
  state.trendName = name && name !== symbol ? name : code;
  const dialog = document.querySelector("#trend-dialog");
  document.querySelector("#trend-title").textContent = state.trendName === code ? code : `${state.trendName} · ${code}`;
  document.querySelectorAll("#trend-periods [data-ktype]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.ktype === ktype));
  });
  const intraday = ktype === "rt";
  for (const [id, enabled] of [["#trend-toggle-ma", !intraday], ["#trend-toggle-bands", !intraday]]) {
    const button = document.querySelector(id);
    if (!button) continue;
    button.disabled = !enabled;
    button.setAttribute("aria-disabled", String(!enabled));
  }
  if (!dialog.open) dialog.showModal();
  document.querySelector("#trend-status").textContent = intraday ? "正在读取分时…" : "正在读取 K 线…";
  try {
    const query = new URLSearchParams({ symbol, ktype });
    const response = await fetch(`/api/${source}/trend?${query}`, { signal: request.signal });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    if (request.signal.aborted) return;
    state.trendModel = result;
    const activityButton = document.querySelector("#trend-toggle-volume");
    const turnoverOnly = source === "indices";
    const activity = trendActivity(result, turnoverOnly);
    activityButton.textContent = activity?.label ?? (turnoverOnly ? "暂无成交额" : "暂无成交量");
    activityButton.disabled = !activity;
    document.querySelector("#trend-status").textContent = result.intraday
      ? ""
      : trendLabels(result).join(" · ");
    paintTrendChart();
  } catch (error) {
    if (request.signal.aborted) return;
    clearTrendChart();
    document.querySelector("#trend-status").textContent = error.message;
  }
}

function paintTrendChart() {
  if (!state.trendModel) return;
  const root = document.documentElement;
  renderTrendChart(document.querySelector("#trend-chart"), state.trendModel, {
    ...state.trendOptions,
    intraday: state.trendModel.intraday === true,
    turnoverOnly: state.trendSource === "indices",
    moyu: root.dataset.moyu === "on",
    dark: root.dataset.theme === "dark",
  });
  requestAnimationFrame(resizeTrendChart);
}

function closeHoldingTrend() {
  document.querySelector("#trend-dialog").close();
}

function clearTrendChart() {
  state.trendRequest?.abort();
  state.trendRequest = null;
  state.trendModel = null;
  const activityButton = document.querySelector("#trend-toggle-volume");
  activityButton.textContent = state.trendSource === "indices" ? "成交额" : "成交量";
  activityButton.disabled = true;
  disposeTrendChart();
}

function startPortfolioPoll() {
  stopPortfolioPoll();
  state.portfolioPoll = setInterval(() => {
    if (state.view !== "portfolio" || document.hidden) return;
    void loadPortfolio({ soft: true });
  }, 2_000);
}

function stopPortfolioPoll() {
  if (!state.portfolioPoll) return;
  clearInterval(state.portfolioPoll);
  state.portfolioPoll = null;
}

async function loadPortfolio({ soft = false } = {}) {
  try {
    const response = await fetch("/api/portfolio");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    state.positions = data.positions;
    const multiplier = document.querySelector("#atr-stop-multiplier");
    if (document.activeElement !== multiplier) multiplier.value = String(data.atrStopMultiplier ?? 2);
    if (soft) renderPortfolioQuotes(data.positions);
    else {
      renderPortfolio(data.positions);
      void loadHoldingTrends();
    }
  } catch (error) {
    if (!soft) showToast(`持仓读取失败：${error.message}`);
  }
}

function renderPortfolioQuotes(positions) {
  const byId = new Map(positions.map((item) => [item.id, item]));
  elements.portfolioRows.querySelectorAll("tr[data-position-id]").forEach((row) => {
    const position = byId.get(row.dataset.positionId);
    if (!position) return;
    const price = row.querySelector('[data-label="最新价"]');
    const day = row.querySelector('[data-label="涨跌幅"]');
    const pnl = row.querySelector('[data-label="持仓盈亏"]');
    if (price) price.textContent = position.latestPrice == null ? "—" : formatPrice(position.latestPrice);
    if (day) {
      day.textContent = formatChange(position.dayChangePct);
      day.className = `num ${changeClass(position.dayChangePct)}`;
    }
    if (pnl) {
      pnl.textContent = formatChange(position.pnlPct);
      pnl.className = `num ${changeClass(position.pnlPct)}`;
    }
  });
  if (elements.portfolioRows.querySelectorAll("tr[data-position-id]").length !== positions.length) {
    renderPortfolio(positions);
  }
}

function sortPortfolioPositions(positions) {
  const { key, direction } = state.portfolioSort;
  if (!key) return [...positions];
  const factor = direction === "asc" ? 1 : -1;
  return [...positions].sort((left, right) => {
    const cmp = compareSortMetric(left[key], right[key]);
    if (cmp !== 0) return cmp * factor;
    return left.symbol.localeCompare(right.symbol, "zh-CN");
  });
}

function compareSortMetric(left, right) {
  const a = left == null || left === "" ? null : Number(left);
  const b = right == null || right === "" ? null : Number(right);
  const aMissing = a === null || !Number.isFinite(a);
  const bMissing = b === null || !Number.isFinite(b);
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function updatePortfolioSortHeaders() {
  document.querySelectorAll("#portfolio-dialog .portfolio-sort").forEach((button) => {
    const active = button.dataset.sortKey === state.portfolioSort.key;
    button.setAttribute("aria-sort", active ? (state.portfolioSort.direction === "asc" ? "ascending" : "descending") : "none");
  });
}

function renderPortfolio(positions) {
  positions = sortPortfolioPositions(positions);
  updatePortfolioSortHeaders();
  document.querySelector("#nav-position-count").textContent = String(positions.length);
  document.querySelector("[data-view-target='portfolio']").title = `我的持仓 · ${positions.length}`;
  const warningCount = positions.filter((item) => item.severity === "warning").length;
  const criticalCount = positions.filter((item) => item.severity === "critical").length;
  document.querySelector("#portfolio-count").textContent = String(positions.length);
  document.querySelector("#portfolio-warning-count").textContent = String(warningCount);
  document.querySelector("#portfolio-critical-count").textContent = String(criticalCount);
  const lastChecked = positions.map((item) => item.lastCheckedAt).filter(Boolean).sort().at(-1);
  document.querySelector("#portfolio-last-check").textContent = lastChecked
    ? `最近巡检 ${formatDate(lastChecked)}`
    : "尚未执行风险巡检";
  elements.portfolioEmpty.hidden = positions.length > 0;
  elements.portfolioRows.innerHTML = positions.map((position) => `
    <tr data-position-id="${escapeHtml(position.id)}">
      <td data-label="标的">
        <button type="button" class="trend-link" data-trend-symbol="${escapeHtml(position.symbol)}" data-trend-name="${escapeHtml(position.latestName || position.symbol)}">
          <strong>${escapeHtml(position.latestName || position.symbol)}</strong>
        </button>
        <small>${escapeHtml(position.symbol)} · ${formatPurchaseDate(position.purchasedAt)} 买入</small>
      </td>
      <td class="num" data-label="数量">${formatQuantity(position.quantity)}</td>
      <td class="num" data-label="成本">${formatPrice(position.costBasis)}</td>
      <td class="num" data-label="最新价">${position.latestPrice == null ? "—" : formatPrice(position.latestPrice)}</td>
      <td data-label="涨跌幅" class="num ${changeClass(position.dayChangePct)}">${formatChange(position.dayChangePct)}</td>
      <td class="num ${changeClass(position.mainNetInflow)}" data-label="主力净流入">${renderMainFlow(position)}</td>
      <td class="num" data-label="ATR止损">${renderAtrStop(position)}</td>
      <td data-label="价格预警">${renderPriceAlerts(position)}</td>
      <td data-label="持仓盈亏" class="num ${changeClass(position.pnlPct)}">${formatChange(position.pnlPct)}</td>
      <td data-label="分时" class="col-intraday">${renderIntradayCell(position.symbol)}</td>
      <td data-label="趋势" class="col-trend">${renderTrend(position)}</td>
      <td data-label="风险状态">
        <span class="risk-badge ${escapeHtml(position.severity || "unchecked")}">${riskLabel(position.severity)}</span>
        <small class="risk-summary">${escapeHtml(position.riskSummary || "等待首次巡检")}</small>
      </td>
      <td class="position-actions">
        <button type="button" data-edit-position="${escapeHtml(position.id)}">修改</button>
        <button type="button" data-delete-position="${escapeHtml(position.id)}">删除</button>
      </td>
    </tr>
  `).join("");
  elements.portfolioRows.querySelectorAll("[data-trend-symbol]").forEach((button) => {
    button.addEventListener("click", () => openTrend(button.dataset.trendSymbol, button.dataset.trendName));
  });
  elements.portfolioRows.querySelectorAll("[data-edit-position]").forEach((button) => {
    button.addEventListener("click", () => editPosition(button.dataset.editPosition));
  });
  elements.portfolioRows.querySelectorAll("[data-delete-position]").forEach((button) => {
    button.addEventListener("click", () => deletePosition(button.dataset.deletePosition));
  });
}

async function savePosition(event) {
  event.preventDefault();
  const id = document.querySelector("#position-id").value;
  const button = document.querySelector("#save-position");
  button.disabled = true;
  try {
    const purchasedAt = new Date(document.querySelector("#position-purchased-at").value);
    if (Number.isNaN(purchasedAt.getTime())) throw new Error("买入时间无效");
    const payload = {
      symbol: document.querySelector("#position-symbol").value.trim(),
      quantity: Number(document.querySelector("#position-quantity").value),
      purchasedAt: purchasedAt.toISOString(),
      costBasis: Number(document.querySelector("#position-cost").value),
      alertAbove: optionalAlertPrice("#position-alert-above"),
      alertBelow: optionalAlertPrice("#position-alert-below"),
    };
    if (payload.alertAbove != null && payload.alertBelow != null && payload.alertAbove <= payload.alertBelow) {
      throw new Error("上涨预警价必须高于下跌预警价");
    }
    const response = await fetch(id ? `/api/portfolio/${encodeURIComponent(id)}` : "/api/portfolio", {
      method: id ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    showToast(id ? "持仓已更新" : "持仓已添加");
    resetPositionForm();
    await loadPortfolio();
  } catch (error) {
    showToast(`保存失败：${error.message}`);
  } finally {
    button.disabled = false;
  }
}

function editPosition(id) {
  const position = state.positions.find((item) => item.id === id);
  if (!position) return;
  document.querySelector("#position-id").value = position.id;
  document.querySelector("#position-symbol").value = position.symbol;
  document.querySelector("#position-quantity").value = String(position.quantity);
  document.querySelector("#position-purchased-at").value = toDateTimeLocal(new Date(position.purchasedAt));
  document.querySelector("#position-cost").value = String(position.costBasis);
  document.querySelector("#position-alert-above").value = position.alertAbove ?? "";
  document.querySelector("#position-alert-below").value = position.alertBelow ?? "";
  document.querySelector("#save-position").textContent = "保存修改";
  document.querySelector("#cancel-position-edit").hidden = false;
  document.querySelector("#position-symbol").focus();
}

function resetPositionForm() {
  elements.positionForm.reset();
  document.querySelector("#position-id").value = "";
  document.querySelector("#position-purchased-at").value = toDateTimeLocal(new Date());
  document.querySelector("#save-position").textContent = "添加持仓";
  document.querySelector("#cancel-position-edit").hidden = true;
}

async function deletePosition(id) {
  const position = state.positions.find((item) => item.id === id);
  if (!position || !window.confirm(`删除持仓 ${position.latestName || position.symbol}？历史巡检快照也会一并删除。`)) return;
  try {
    const response = await fetch(`/api/portfolio/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || `HTTP ${response.status}`);
    }
    showToast("持仓已删除");
    await loadPortfolio();
  } catch (error) {
    showToast(`删除失败：${error.message}`);
  }
}

async function runPortfolioCheck() {
  const button = document.querySelector("#run-portfolio-check");
  button.disabled = true;
  button.textContent = "巡检已启动";
  try {
    const response = await fetch("/api/tasks/portfolio-risk-check/run", { method: "POST" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    showToast("持仓风险巡检已开始");
    setTimeout(async () => {
      await Promise.all([loadPortfolio(), loadDashboard()]);
      button.disabled = false;
      button.textContent = "立即巡检";
    }, 3500);
  } catch (error) {
    showToast(`巡检启动失败：${error.message}`);
    button.disabled = false;
    button.textContent = "立即巡检";
  }
}

async function openCapabilities(refresh = false) {
  if (state.view !== "capabilities") await setView("capabilities", { refresh });
  else await loadCapabilities(refresh);
}

async function loadCapabilities(refresh = false) {
  elements.skillLedger.innerHTML = loadingLedger();
  elements.mcpLedger.innerHTML = loadingLedger();
  elements.connectionLedger.innerHTML = loadingLedger();
  elements.toolLedger.innerHTML = loadingLedger();
  try {
    const response = await fetch(`/api/capabilities${refresh ? "?refresh=true" : ""}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    renderCapabilities(data);
  } catch (error) {
    const failure = `<div class="ledger-empty">能力清单读取失败：${escapeHtml(error.message)}</div>`;
    elements.skillLedger.innerHTML = failure;
    elements.mcpLedger.innerHTML = failure;
    elements.connectionLedger.innerHTML = failure;
    elements.toolLedger.innerHTML = failure;
  }
}

function renderCapabilities(data) {
  document.querySelector("#skill-total").textContent = String(data.skills.length);
  document.querySelector("#mcp-total").textContent = String(data.mcps.length);
  document.querySelector("#connection-total").textContent = String(data.connections.length);
  document.querySelector("#tool-total").textContent = String(data.tools.length);

  elements.skillLedger.innerHTML = data.skills.length
    ? data.skills.map((skill) => ledgerItem(skill, [
      ["位置", skill.location],
    ])).join("")
    : `<div class="ledger-empty">
        <strong>尚未安装 Skill</strong>
        <code class="install-command">livermore skill install futuapi</code>
      </div>`;

  elements.mcpLedger.innerHTML = data.mcps.length
    ? data.mcps.map(renderMcp).join("")
    : `<div class="ledger-empty"><strong>还没有 MCP</strong></div>`;
  elements.connectionLedger.innerHTML = data.connections.map((connection) => ledgerItem(connection, [
    ["类型", connection.kind],
    ["地址", connection.endpoint],
  ])).join("");
  elements.toolLedger.innerHTML = data.tools.map((tool) => ledgerItem(tool, [
    ["工具名", tool.name],
  ])).join("");
}

function renderMcp(mcp) {
  const tools = mcp.tools?.length
    ? `<p class="mcp-tool-summary">${escapeHtml(mcp.tools.map((tool) => tool.name).join(" · "))}</p>`
    : "";
  const deleteButton = mcp.system
    ? ""
    : `<button class="secondary-action mcp-delete" type="button" data-mcp-delete="${escapeHtml(mcp.id)}">删除</button>`;
  return `<article class="ledger-item mcp-card" data-mcp-id="${escapeHtml(mcp.id)}" data-mcp-system="${mcp.system ? "true" : "false"}">
    <div class="ledger-item-head">
      <strong>${escapeHtml(mcp.name)}</strong>
      <span class="ledger-status ${escapeHtml(mcp.status)}">${capabilityStatus(mcp.status)}</span>
    </div>
    ${mcp.description ? `<p>${escapeHtml(mcp.description)}</p>` : ""}
    <dl>
      <div><dt>地址</dt><dd>${escapeHtml(mcp.endpoint)}</dd></div>
      <div><dt>密钥</dt><dd>${mcp.id === "tavily" && mcp.tavilyKeys?.length ? `${mcp.tavilyKeys.length} 个 Key` : (mcp.hasApiKey ? "已保存" : "未填写")}</dd></div>
    </dl>
    ${mcp.lastError ? `<p class="mcp-error">${escapeHtml(mcp.lastError)}</p>` : ""}
    ${tools}
    <div class="mcp-card-actions">
      <label class="mcp-switch"><input type="checkbox" data-mcp-toggle="${escapeHtml(mcp.id)}" ${mcp.enabled ? "checked" : ""}><span>${mcp.enabled ? "开启" : "关闭"}</span></label>
      <button class="secondary-action" type="button" data-mcp-refresh="${escapeHtml(mcp.id)}">检测</button>
      <button class="secondary-action" type="button" data-mcp-edit="${escapeHtml(mcp.id)}">配置</button>
      ${deleteButton}
    </div>
  </article>`;
}

const tavilyKeyEditor = {
  retained: [],
  pendingAdd: [],
};

function maskTavilyKeyPreview(key) {
  const trimmed = String(key || "").trim();
  if (trimmed.length <= 10) return "••••••";
  const head = trimmed.slice(0, 6);
  const tail = trimmed.slice(-4);
  const hidden = Math.max(trimmed.length - head.length - tail.length, 4);
  return `${head}${"•".repeat(Math.min(hidden, 12))}${tail}`;
}

function renderTavilyKeysEditor() {
  const list = document.querySelector("#tavily-keys-list");
  const count = document.querySelector("#tavily-keys-count");
  if (!list || !count) return;
  const retainedActive = tavilyKeyEditor.retained.filter((item) => !item.remove).length;
  count.textContent = String(retainedActive + tavilyKeyEditor.pendingAdd.length);
  const rows = [];
  for (const item of tavilyKeyEditor.retained) {
    const badges = [];
    if (item.exhausted) badges.push('<span class="tavily-key-badge exhausted">本月已耗尽</span>');
  if (item.remove) badges.push('<span class="tavily-key-badge">待删除</span>');
    rows.push(`<li class="tavily-key-row${item.remove ? " is-removed" : ""}" data-tavily-fp="${escapeHtml(item.fingerprint)}">
      <span class="tavily-key-mask">#${item.index} ${escapeHtml(item.mask)}</span>
      <span class="tavily-key-badges">${badges.join("")}</span>
      <button class="secondary-action tavily-key-toggle" type="button" data-tavily-fp="${escapeHtml(item.fingerprint)}">${item.remove ? "撤销" : "删除"}</button>
    </li>`);
  }
  tavilyKeyEditor.pendingAdd.forEach((item, index) => {
    rows.push(`<li class="tavily-key-row is-pending" data-tavily-pending="${index}">
      <span class="tavily-key-mask">新增 ${escapeHtml(item.mask)}</span>
      <span class="tavily-key-badge">待保存</span>
      <button class="secondary-action tavily-key-pending-remove" type="button" data-tavily-pending="${index}">移除</button>
    </li>`);
  });
  list.innerHTML = rows.length
    ? rows.join("")
    : `<li class="tavily-key-row"><span class="tavily-key-mask">尚未配置 Key</span></li>`;
}

function resetTavilyKeysEditor(keys) {
  tavilyKeyEditor.retained = (keys || []).map((item) => ({ ...item, remove: false }));
  tavilyKeyEditor.pendingAdd = [];
  const addField = document.querySelector("#tavily-key-add");
  if (addField) addField.value = "";
  renderTavilyKeysEditor();
}

function formatTavilyUsageLine(usage) {
  if (!usage) return "";
  const limit = usage.limit === null || usage.limit === undefined ? "不限" : usage.limit;
  const parts = [`本月额度 ${usage.usage} / ${limit}`];
  if (usage.searchUsage !== undefined) parts.push(`搜索 ${usage.searchUsage}`);
  if (usage.currentPlan) parts.push(usage.currentPlan);
  return parts.join(" · ");
}

function formatTavilyKeyProbeToast(probe) {
  if (!probe?.keys?.length) return "";
  const bad = probe.keys.filter((item) => !item.ok);
  if (!bad.length) return `${probe.available}/${probe.total} 个 Key 全部可用。`;
  const detail = bad.map((item) => `#${item.index}（${item.mask}）${item.error ? `：${item.error}` : ""}`).join("；");
  return `${probe.available}/${probe.total} 个 Key 可用。不可用：${detail}`;
}

function openTavilyProbeDialog(probe, extra) {
  const dialog = document.querySelector("#tavily-probe-dialog");
  if (!dialog || !probe?.keys?.length) return;
  const summary = document.querySelector("#tavily-probe-summary");
  const list = document.querySelector("#tavily-probe-list");
  const toolNote = extra?.toolCount ? `已注册 ${extra.toolCount} 个 MCP 工具。` : extra?.toolsFailed ? "工具登记未完成（详见各 Key MCP 状态）。" : "";
  summary.textContent = `已对全部 ${probe.total} 个 Key 查询用量，并按用量重置本月状态；${probe.available} 个 MCP 连通可用。${extra?.poolExhaustedCount ? `其中 ${extra.poolExhaustedCount} 个用量已达上限。` : ""} ${toolNote}`.trim();
  list.innerHTML = probe.keys.map((item) => {
    const mcpStatus = item.ok
      ? '<span class="tavily-probe-status ok">MCP 可用</span>'
      : `<span class="tavily-probe-status bad">MCP 不可用</span>`;
    const exhausted = item.poolExhausted
      ? '<span class="tavily-key-badge exhausted">额度已用完</span>'
      : "";
    const usageLine = item.usage
      ? `<p class="tavily-probe-usage">${escapeHtml(formatTavilyUsageLine(item.usage))}</p>`
      : item.usageError
        ? `<p class="tavily-probe-error">用量：${escapeHtml(item.usageError)}</p>`
        : '<p class="tavily-probe-error">未获取用量</p>';
    const err = item.error ? `<p class="tavily-probe-error">MCP：${escapeHtml(item.error)}</p>` : "";
    return `<article class="tavily-probe-item">
      <div class="tavily-probe-item-head">
        <strong>#${item.index} ${escapeHtml(item.mask)}</strong>
        <span class="tavily-probe-item-tags">${exhausted}${mcpStatus}</span>
      </div>
      ${usageLine}
      ${err}
    </article>`;
  }).join("");
  dialog.showModal();
}

function tavilyProbeDialogExtra(payload) {
  const probe = payload.keyProbe;
  if (!probe?.keys?.length) return null;
  return {
    toolCount: payload.toolCount ?? payload.tools?.length ?? 0,
    toolsFailed: !payload.tools?.length && Boolean(payload.lastError),
    poolExhaustedCount: probe.keys.filter((item) => item.poolExhausted).length,
  };
}

function toastMcpRefresh(payload, mcpId) {
  if (mcpId === "tavily" && payload.keyProbe?.keys?.length) {
    openTavilyProbeDialog(payload.keyProbe, tavilyProbeDialogExtra(payload));
    if (!payload.tools?.length && payload.lastError) showToast("用量已更新，工具登记未成功");
    return;
  }
  const probeMsg = formatTavilyKeyProbeToast(payload.keyProbe);
  if (probeMsg) {
    const toolPart = payload.tools?.length ? `已注册 ${payload.tools.length} 个工具。` : "";
    showToast(`${probeMsg}${toolPart ? ` ${toolPart}` : ""}`);
    return;
  }
  showToast(payload.tools?.length ? `已检测到 ${payload.tools.length} 个工具` : "没有检测到工具");
}

function openMcpForm(mcp) {
  elements.mcpForm.hidden = false;
  document.querySelector("#add-mcp").hidden = true;
  const idField = document.querySelector("#mcp-id");
  const modeField = document.querySelector("#mcp-mode");
  const apiField = document.querySelector("#mcp-api-key-field");
  const jsonField = document.querySelector("#mcp-json-field");
  const title = document.querySelector("#mcp-form-title");
  idField.value = mcp?.id || "";
  document.querySelector("#mcp-api-key").value = "";
  document.querySelector("#mcp-tavily-keys-field").hidden = true;
  if (!mcp) {
    modeField.value = "create-json";
    apiField.hidden = true;
    jsonField.hidden = false;
    title.textContent = "添加 MCP";
    document.querySelector("#mcp-json").value = JSON.stringify({
      name: "Example MCP",
      url: "https://mcp.example.com/mcp/",
      description: "",
      authQueryParam: null,
      apiKey: "",
    }, null, 2);
    elements.mcpForm.querySelector("button[type=submit]").textContent = "添加";
    elements.mcpForm.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  if (mcp.system) {
    modeField.value = "tavily-key";
    const tavilyField = document.querySelector("#mcp-tavily-keys-field");
    apiField.hidden = true;
    tavilyField.hidden = false;
    jsonField.hidden = true;
    title.textContent = mcp.name;
    resetTavilyKeysEditor(mcp.tavilyKeys);
    elements.mcpForm.querySelector("button[type=submit]").textContent = "保存";
    elements.mcpForm.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  modeField.value = "edit-json";
  apiField.hidden = true;
  jsonField.hidden = false;
  title.textContent = mcp.name;
  document.querySelector("#mcp-json").value = JSON.stringify({
    ...mcp.config,
    apiKey: "",
  }, null, 2);
  elements.mcpForm.querySelector("button[type=submit]").textContent = "保存";
  elements.mcpForm.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function closeMcpForm() {
  elements.mcpForm.hidden = true;
  elements.mcpForm.reset();
  document.querySelector("#mcp-api-key-field").hidden = false;
  document.querySelector("#mcp-tavily-keys-field").hidden = true;
  document.querySelector("#mcp-json-field").hidden = true;
  document.querySelector("#add-mcp").hidden = false;
  resetTavilyKeysEditor([]);
}

async function saveMcp(event) {
  event.preventDefault();
  const id = document.querySelector("#mcp-id").value;
  const mode = document.querySelector("#mcp-mode").value;
  try {
    let body;
    if (mode === "tavily-key") {
      const removeFingerprints = tavilyKeyEditor.retained.filter((item) => item.remove).map((item) => item.fingerprint);
      const add = tavilyKeyEditor.pendingAdd.map((item) => item.value);
      const addField = document.querySelector("#tavily-key-add").value.trim();
      if (addField) add.push(addField);
      const remaining = tavilyKeyEditor.retained.filter((item) => !item.remove).length;
      if (!removeFingerprints.length && !add.length) {
        if (remaining + add.length === 0) throw new Error("请至少保留或新增一个 Tavily API Key。");
        closeMcpForm();
        showToast("Key 没有变更");
        return;
      }
      if (remaining + add.length === 0) throw new Error("不能删除全部 Key，请至少保留一个或新增 Key。");
      body = {
        tavilyKeyPatch: {
          ...(removeFingerprints.length ? { removeFingerprints } : {}),
          ...(add.length ? { add } : {}),
        },
      };
    } else {
      body = JSON.parse(document.querySelector("#mcp-json").value);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("JSON 必须是对象。");
    }
    const response = await fetch(id ? `/api/mcp/${encodeURIComponent(id)}` : "/api/mcp", {
      method: id ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    closeMcpForm();
    showToast(id ? "MCP 已更新" : "MCP 已添加");
    await reloadCapabilities();
    if (!id || mode === "tavily-key") {
      const targetId = id || payload.id;
      const refreshed = await fetch(`/api/mcp/${encodeURIComponent(targetId)}/refresh`, { method: "POST" });
      if (!refreshed.ok) {
        const failure = await refreshed.json().catch(() => ({}));
        if (targetId === "tavily" && failure.keyProbe?.keys?.length) openTavilyProbeDialog(failure.keyProbe);
        else showToast(failure.error || formatTavilyKeyProbeToast(failure.keyProbe) || "已保存，工具检测失败");
      } else {
        const refreshedPayload = await refreshed.json().catch(() => ({}));
        toastMcpRefresh(refreshedPayload, targetId);
      }
      await reloadCapabilities();
    }
    loadDashboard();
  } catch (error) {
    showToast(error.message);
  }
}

async function onMcpChange(event) {
  const toggle = event.target.closest("[data-mcp-toggle]");
  if (!toggle) return;
  try {
    await patchMcp(toggle.dataset.mcpToggle, { enabled: toggle.checked });
    if (toggle.checked) {
      const refreshed = await fetch(`/api/mcp/${encodeURIComponent(toggle.dataset.mcpToggle)}/refresh`, { method: "POST" });
      const payload = await refreshed.json().catch(() => ({}));
      if (!refreshed.ok) {
        if (toggle.dataset.mcpToggle === "tavily" && payload.keyProbe?.keys?.length) openTavilyProbeDialog(payload.keyProbe);
        else showToast(payload.error || "已开启，但工具检测失败");
      }
      else {
        const probeMsg = formatTavilyKeyProbeToast(payload.keyProbe);
        if (probeMsg) showToast(`MCP 已开启。${probeMsg}`);
        else showToast(payload.tools?.length ? `MCP 已开启，检测到 ${payload.tools.length} 个工具` : "MCP 已开启");
      }
    } else {
      showToast("MCP 已关闭");
    }
    await reloadCapabilities();
    loadDashboard();
  } catch (error) {
    showToast(error.message);
    await reloadCapabilities();
  }
}

async function onMcpClick(event) {
  if (event.target.closest("[data-mcp-toggle], .mcp-card-actions label, .mcp-switch")) return;
  const refresh = event.target.closest("[data-mcp-refresh]");
  const edit = event.target.closest("[data-mcp-edit]");
  const remove = event.target.closest("[data-mcp-delete]");
  const card = event.target.closest("[data-mcp-id]");
  const id = card?.dataset.mcpId;
  if (!id) return;
  if (!refresh && !edit && !remove) {
    if (card.dataset.mcpSystem === "true") return;
    await openMcpEditor(id);
    return;
  }
  try {
    if (refresh) {
      const response = await fetch(`/api/mcp/${encodeURIComponent(id)}/refresh`, { method: "POST" });
      const payload = await response.json();
      if (!response.ok) {
        if (id === "tavily" && payload.keyProbe?.keys?.length) {
          openTavilyProbeDialog(payload.keyProbe, tavilyProbeDialogExtra(payload));
          await reloadCapabilities();
          loadDashboard();
          return;
        }
        throw new Error(payload.error || `HTTP ${response.status}`);
      }
      toastMcpRefresh(payload, id);
    } else if (remove) {
      const name = card.querySelector("strong")?.childNodes[0]?.textContent?.trim() || "这个 MCP";
      if (!confirm(`删除 MCP「${name}」？`)) return;
      const response = await fetch(`/api/mcp/${encodeURIComponent(id)}`, { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
      showToast("MCP 已删除");
    } else if (edit) {
      await openMcpEditor(id);
      return;
    }
    await reloadCapabilities();
    loadDashboard();
  } catch (error) {
    showToast(error.message);
    await reloadCapabilities();
  }
}

async function openMcpEditor(id) {
  const response = await fetch("/api/capabilities");
  const data = await response.json();
  const mcp = data.mcps.find((item) => item.id === id);
  if (!mcp) throw new Error("MCP 不存在。");
  openMcpForm(mcp);
}

async function patchMcp(id, body) {
  const response = await fetch(`/api/mcp/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

async function reloadCapabilities() {
  const response = await fetch("/api/capabilities");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  renderCapabilities(await response.json());
}

function ledgerItem(item, metadata) {
  return `<article class="ledger-item">
    <div class="ledger-item-head">
      <strong>${escapeHtml(item.label || item.name)}</strong>
      <span class="ledger-status ${escapeHtml(item.status)}">${capabilityStatus(item.status)}</span>
    </div>
    <p>${escapeHtml(item.description || "")}</p>
    <dl>${metadata.map(([label, value]) => `
      <div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value || "—")}</dd></div>
    `).join("")}</dl>
  </article>`;
}

function loadingLedger() {
  return `<div class="ledger-empty">正在读取本地能力清单…</div>`;
}

function capabilityStatus(status) {
  return ({
    available: "可用",
    loadable: "可读取",
    configured: "已配置",
    "needs-configuration": "待配置",
    disabled: "已关闭",
  })[status] || status;
}

function setSendState(running) {
  elements.send.dataset.state = running ? "running" : "idle";
  elements.send.disabled = false;
  elements.send.setAttribute("aria-label", running ? "中断生成" : "发送消息");
  elements.send.title = running ? "中断生成" : "发送消息";
  elements.send.innerHTML = running
    ? `<svg class="icon"><use href="#i-stop"/></svg>`
    : `<svg class="icon"><use href="#i-arrow"/></svg>`;
}

function interruptChat() {
  state.chatAbort?.abort();
}

function formatChatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.max(0.1, ms / 1000).toFixed(1)} 秒`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remain = Math.round(seconds % 60);
  return remain ? `${minutes} 分 ${remain} 秒` : `${minutes} 分`;
}

function showMessageDuration(article, durationMs) {
  if (!article || !Number.isFinite(durationMs) || durationMs < 0) return;
  let node = article.querySelector(".message-duration");
  if (!node) {
    node = document.createElement("div");
    node.className = "message-duration";
    article.append(node);
  }
  node.textContent = formatChatDuration(durationMs);
}

async function sendMessage(rawMessage, options = {}) {
  const message = rawMessage?.trim();
  if (!message || state.sending || state.switchingChat) return;
  const replaceFrom = Number.isInteger(options.replaceFrom) ? options.replaceFrom : undefined;
  cancelMessageEdit();
  if (replaceFrom !== undefined) {
    const target = elements.messages.querySelector(`.message.user[data-user-index="${replaceFrom}"]`);
    if (!target) { showToast("找不到要修改的输入"); return; }
    let node = target;
    while (node) {
      const next = node.nextElementSibling;
      if (node !== elements.welcome) node.remove();
      node = next;
    }
  }
  const startedAt = Date.now();
  const abort = new AbortController();
  state.chatAbort = abort;
  state.sending = true;
  document.body.dataset.sending = "on";
  setSendState(true);
  elements.prompt.value = "";
  autoSize();
  elements.welcome.hidden = true;
  appendMessage("user", message, { source: message, userIndex: replaceFrom });
  const assistantBody = appendMessage("assistant", "", { liveProcess: true });
  const assistantArticle = assistantBody.closest(".message.assistant");
  const process = createMessageProcess(assistantArticle, { open: true, live: true });
  let accumulated = "";
  let markdown = "";
  let markdownNode = null;
  let completed = false;
  let interrupted = false;

  try {
    if (!state.sessionId) {
      const created = await fetch("/api/chat/sessions", { method: "POST", signal: abort.signal });
      const record = await created.json();
      if (!created.ok) throw new Error(record.error || `HTTP ${created.status}`);
      state.sessionId = record.id; localStorage.setItem("livermore.sessionId", record.id);
    }
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: state.sessionId || undefined, message, ...(replaceFrom === undefined ? {} : { replaceFrom }) }),
      signal: abort.signal,
    });
    if (!response.ok || !response.body) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const event = parseSse(block);
        if (!event) continue;
        if (event.type === "session") {
          state.sessionId = event.data.sessionId;
          localStorage.setItem("livermore.sessionId", state.sessionId);
          loadChatHistory();
        } else if (event.type === "delta") {
          const { text, newMessage } = event.data;
          accumulated += (newMessage && accumulated ? "\n\n" : "") + text;
          markdown += (newMessage && markdown ? "\n\n" : "") + text;
          if (!markdownNode) markdownNode = appendOutputBlock(assistantBody, { type: "markdown", text: markdown });
          else markdownNode.innerHTML = renderReportMarkdown(markdown);
          assistantArticle._sourceText = accumulated;
          scrollMessages();
        } else if (event.type === "chart") {
          appendOutputBlock(assistantBody, event.data);
          markdown = "";
          markdownNode = null;
          scrollMessages();
        } else if (event.type === "thinking") {
          process.appendThinking(event.data.text || "");
          elements.toolActivity.hidden = false;
          elements.toolLabel.textContent = "正在思考";
          scrollMessages();
        } else if (event.type === "tool_start") {
          const label = toolLabel(event.data.name);
          process.appendStep(`→ ${label}`);
          process.setCurrent(label);
          elements.toolActivity.hidden = false;
          elements.toolLabel.textContent = label;
          scrollMessages();
        } else if (event.type === "tool_end") {
          const label = toolLabel(event.data.name);
          process.appendStep(event.data.error ? `✗ ${label}` : `✓ ${label}`);
          process.setCurrent(event.data.error ? "资料查询失败，正在调整回答" : "资料已读取，正在综合");
          elements.toolLabel.textContent = event.data.error ? "资料查询失败，正在调整回答" : "资料已读取，正在综合";
          scrollMessages();
        } else if (event.type === "error") {
          throw new Error(event.data.message);
        }
      }
      if (done) break;
    }
    if (!assistantBody.hasChildNodes()) assistantBody.textContent = "本次没有生成文本回答。";
    completed = true;
    process.finish();
    showMessageDuration(assistantArticle, Date.now() - startedAt);
  } catch (error) {
    interrupted = abort.signal.aborted || error?.name === "AbortError";
    const failure = document.createElement("p");
    failure.textContent = interrupted ? "已中断本次回答。" : `对话没有完成：${error.message}`;
    assistantBody.append(failure);
    process.finish({ failed: true });
    showMessageDuration(assistantArticle, Date.now() - startedAt);
  } finally {
    const durationMs = Date.now() - startedAt;
    state.sending = false;
    state.chatAbort = null;
    delete document.body.dataset.sending;
    setSendState(false);
    elements.toolActivity.hidden = true;
    if (!completed && state.sessionId) {
      await waitForChatIdle(state.sessionId);
      await openChat(state.sessionId);
      const lastAssistant = [...elements.messages.querySelectorAll(".message.assistant")].at(-1);
      if (lastAssistant && !lastAssistant.querySelector(".message-duration")) showMessageDuration(lastAssistant, durationMs);
    } else {
      const title = state.chats.find((item) => item.id === state.sessionId)?.title;
      if (title) document.querySelector("#chat-session-title").textContent = title;
      await loadChatHistory();
    }
    elements.prompt.focus();
    loadDashboard();
  }
}

let editingMessage = null;

function cancelMessageEdit() {
  if (!editingMessage) return;
  const article = editingMessage;
  editingMessage = null;
  article.classList.remove("editing");
  const body = article.querySelector(".message-body");
  body.innerHTML = renderReportMarkdown(article._sourceText || "");
  const edit = article.querySelector(".message-edit");
  if (edit) edit.hidden = false;
}

function startEditMessage(article) {
  if (state.sending || state.switchingChat) { showToast("请等待当前对话操作完成后再修改"); return; }
  if (editingMessage === article) return;
  cancelMessageEdit();
  editingMessage = article;
  article.classList.add("editing");
  const body = article.querySelector(".message-body");
  body.innerHTML = "";
  const textarea = document.createElement("textarea");
  textarea.className = "message-editor";
  textarea.value = article._sourceText || "";
  textarea.maxLength = 20000;
  textarea.setAttribute("aria-label", "修改输入");
  const actions = document.createElement("div");
  actions.className = "message-editor-actions";
  actions.innerHTML = `<button class="message-edit-cancel" type="button">取消</button><button class="message-edit-submit" type="button">重新发起</button>`;
  body.append(textarea, actions);
  const edit = article.querySelector(".message-edit");
  if (edit) edit.hidden = true;
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

function appendOutputBlock(body, block) {
  if (block.type === "chart") {
    const chart = createChatChart(block);
    body.append(chart);
    return chart;
  }
  const markdown = document.createElement("div");
  markdown.innerHTML = renderReportMarkdown(block.text);
  body.append(markdown);
  return markdown;
}

function appendMessage(role, text, options = {}) {
  const article = document.createElement("article");
  article.className = `message ${role}`;
  const label = document.createElement("div");
  label.className = "message-role";
  label.textContent = role === "user" ? "You" : "Livermore";
  article.append(label);
  if (role === "assistant") {
    createMessageProcess(article, {
      thinking: options.thinking,
      tools: options.tools,
      open: options.liveProcess === true,
      live: options.liveProcess === true,
    });
  }
  const body = document.createElement("div");
  body.className = "message-body";
  if (options.blocks) {
    for (const block of options.blocks) appendOutputBlock(body, block);
  } else body.innerHTML = renderReportMarkdown(text);
  article.append(body);
  const source = options.source ?? text;
  if (source) article._sourceText = source;
  if (role === "user") {
    const userIndex = Number.isInteger(options.userIndex) ? options.userIndex : elements.messages.querySelectorAll(".message.user").length;
    article.dataset.userIndex = String(userIndex);
    const actions = document.createElement("div");
    actions.className = "message-actions";
    actions.innerHTML = `<button class="message-edit" type="button" aria-label="修改这条输入"><svg class="icon"><use href="#i-compose"/></svg></button>`;
    article.append(actions);
  } else if (role === "assistant") {
    const actions = document.createElement("div");
    actions.className = "message-actions";
    actions.innerHTML = `<button class="message-copy" type="button">复制</button>`;
    article.append(actions);
    if (Number.isFinite(options.durationMs)) showMessageDuration(article, options.durationMs);
  }
  elements.messages.append(article);
  scrollMessages();
  return body;
}

function createMessageProcess(article, options = {}) {
  if (!article) {
    return {
      appendThinking() {},
      appendStep() {},
      setCurrent() {},
      finish() {},
    };
  }
  let root = article.querySelector(".message-thinking");
  if (!root) {
    root = document.createElement("details");
    root.className = "message-thinking";
    root.innerHTML = `
      <summary><span class="message-thinking-title">思考过程</span><span class="message-thinking-current" hidden></span></summary>
      <div class="message-thinking-body">
        <ol class="message-thinking-steps" hidden></ol>
        <pre class="message-thinking-text" hidden></pre>
      </div>`;
    const body = article.querySelector(".message-body");
    if (body) article.insertBefore(root, body);
    else article.append(root);
  }
  root.open = options.open === true;
  root.dataset.live = options.live ? "on" : "off";
  const body = root.querySelector(".message-thinking-body");
  const steps = root.querySelector(".message-thinking-steps");
  const text = root.querySelector(".message-thinking-text");
  const current = root.querySelector(".message-thinking-current");
  const title = root.querySelector(".message-thinking-title");
  let thinking = typeof options.thinking === "string" ? options.thinking : "";
  let status = body.querySelector(".message-thinking-status");
  if (!status) {
    status = document.createElement("p");
    status.className = "message-thinking-status";
    body.prepend(status);
  }
  const followThinking = () => {
    if (root.dataset.live !== "on" || !root.open) return;
    const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
    if (distance > 28 && body.dataset.follow === "off") return;
    body.scrollTop = body.scrollHeight;
    body.dataset.follow = "on";
  };
  body.addEventListener("scroll", () => {
    const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
    body.dataset.follow = distance > 28 ? "off" : "on";
  });
  const sync = () => {
    const hasSteps = steps.children.length > 0;
    const hasThinking = thinking.trim().length > 0;
    const live = root.dataset.live === "on";
    steps.hidden = !hasSteps;
    text.hidden = !hasThinking;
    text.textContent = thinking;
    status.hidden = !live || hasSteps || hasThinking;
    status.textContent = live ? "Agent 正在启动…" : "";
    root.hidden = !hasSteps && !hasThinking && !live;
    followThinking();
  };
  const appendThinking = (chunk) => {
    if (!chunk) return;
    thinking += chunk;
    if (thinking.length > 16_000) thinking = thinking.slice(-12_000);
    sync();
  };
  const appendStep = (line) => {
    if (!line) return;
    const last = steps.lastElementChild?.textContent;
    if (last === line) return;
    const item = document.createElement("li");
    item.textContent = line;
    steps.append(item);
    while (steps.children.length > 40) steps.firstElementChild.remove();
    sync();
  };
  const setCurrent = (label) => {
    if (!label) {
      current.hidden = true;
      current.textContent = "";
      return;
    }
    current.hidden = false;
    current.textContent = label;
  };
  const finish = ({ failed = false } = {}) => {
    root.dataset.live = "off";
    setCurrent("");
    title.textContent = failed ? "执行过程（未完成）" : "思考过程";
    root.open = false;
    sync();
  };
  for (const name of options.tools || []) appendStep(`→ ${toolLabel(name)}`);
  sync();
  return { appendThinking, appendStep, setCurrent, finish };
}

elements.messages.addEventListener("click", (event) => {
  if (event.target.closest(".message-copy")) {
    const article = event.target.closest(".message.assistant");
    if (article) void copyAssistantMessage(article);
    return;
  }
  const article = event.target.closest(".message.user");
  if (!article) return;
  if (event.target.closest(".message-edit")) startEditMessage(article);
  else if (event.target.closest(".message-edit-cancel")) cancelMessageEdit();
  else if (event.target.closest(".message-edit-submit")) sendMessage(article.querySelector(".message-editor")?.value, { replaceFrom: Number(article.dataset.userIndex) });
});

async function copyAssistantMessage(article) {
  const text = String(article._sourceText || article.querySelector(".message-body")?.innerText || "").trim();
  if (!text) {
    showToast("当前没有可复制的内容");
    return;
  }
  try {
    await copyPlainText(text);
    showToast("已复制模型回答");
  } catch (error) {
    showToast(`复制失败：${error.message}`);
  }
}

async function copyPlainText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.append(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("浏览器不允许访问剪贴板");
}
elements.messages.addEventListener("keydown", (event) => {
  if (!event.target.classList?.contains("message-editor")) return;
  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelMessageEdit(); }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    const article = event.target.closest(".message.user");
    sendMessage(event.target.value, { replaceFrom: Number(article.dataset.userIndex) });
  }
});

async function runTask(task) {
  const current = state.dashboard?.tasks.find((item) => item.task === task);
  if (!current || current.running || state.pendingTaskRuns.has(task)) return;
  const pending = { previousId: current.latest?.id };
  state.pendingTaskRuns.set(task, pending);
  renderDashboard(state.dashboard);
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(task)}/run`, { method: "POST" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${response.status}`);
    }
    showToast(`已提交「${taskShortName(task)}」`);
    setTimeout(loadDashboard, 750);
    setTimeout(async () => {
      if (state.pendingTaskRuns.get(task) !== pending) return;
      await loadDashboard();
      if (state.pendingTaskRuns.get(task) !== pending) return;
      state.pendingTaskRuns.delete(task);
      renderDashboard(state.dashboard);
      showToast(`暂未收到「${taskShortName(task)}」的运行记录，可刷新确认。`);
    }, 12_000);
  } catch (error) {
    state.pendingTaskRuns.delete(task);
    renderDashboard(state.dashboard);
    showToast(`任务启动失败：${error.message}`);
    void loadDashboard();
  }
}

async function openRun(id) {
  elements.dialogTitle.textContent = "正在读取任务…";
  elements.dialogMeta.innerHTML = "";
  elements.dialogEvaluations.innerHTML = "";
  elements.dialogReport.textContent = "";
  elements.dialog.showModal();
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(id)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const run = await response.json();
    elements.dialogTitle.textContent = `${taskShortName(run.task)} · ${modeLabel(run.mode)}`;
    const metadata = [
      `状态 ${statusLabel(run.status)}`,
      `运行 ${formatDate(run.startedAt)}`,
      `耗时 ${run.durationMs == null ? "—" : formatDuration(run.durationMs)}`,
      `${run.task.startsWith("custom-") ? "工具调用" : "来源"} ${run.sourceCount}`,
      `Token ${run.inputTokens + run.outputTokens + run.cacheReadTokens + run.cacheWriteTokens}`,
      `成本 ${formatCost(run.cost, run.costCurrency)}`,
    ];
    elements.dialogMeta.innerHTML = metadata
      .map((item) => `<span>${escapeHtml(item)}</span>`)
      .join("")
      + (run.traceId
        ? `<a href="${escapeHtml(traceUrl(run.traceId))}" target="_blank" rel="noreferrer">Trace ${escapeHtml(run.traceId.slice(0, 12))} ↗</a>`
        : "<span>无 Trace</span>");
    elements.dialogEvaluations.innerHTML = run.evaluations.map((evaluation) => `
      <div class="evaluation">
        <strong>${escapeHtml(evaluation.evaluator)} · ${escapeHtml(evaluation.label)}</strong>
        ${escapeHtml(evaluation.explanation)}
      </div>
    `).join("");
    if (!elements.dialog.open) return;
    if (run.reportBlocks) {
      elements.dialogReport.replaceChildren();
      for (const block of run.reportBlocks) appendOutputBlock(elements.dialogReport, block);
    } else {
      elements.dialogReport.innerHTML = run.report
        ? renderReportMarkdown(run.report)
        : `<p>${escapeHtml(run.errorMessage || (run.status === "running" ? "任务正在运行，完成后可查看报告。" : "本次运行没有报告。"))}</p>`;
    }
  } catch (error) {
    elements.dialogTitle.textContent = "任务读取失败";
    elements.dialogReport.textContent = error.message;
  }
}

function traceUrl(traceId) {
  const phoenixUrl = state.dashboard?.agent?.phoenixUrl || "http://localhost:6006";
  return `${phoenixUrl.replace(/\/+$/, "")}/redirects/traces/${encodeURIComponent(traceId)}`;
}

function parseSse(block) {
  let type = "message";
  const data = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) type = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trim());
  }
  if (!data.length) return null;
  try { return { type, data: JSON.parse(data.join("\n")) }; }
  catch { return null; }
}

function renderReportMarkdown(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const output = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = line.match(/^```([\w-]*)\s*$/);
    if (fence) {
      const language = fence[1] || "text";
      const code = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      output.push(`<pre data-language="${escapeHtml(language)}"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 6);
      output.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    if (isTableHeader(lines, index)) {
      const headers = tableCells(lines[index]);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        rows.push(tableCells(lines[index]));
        index += 1;
      }
      output.push(`<div class="table-wrap"><table><thead><tr>${headers.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join("")}</tr></thead><tbody>${
        rows.map((row) => `<tr>${headers.map((_, cellIndex) => `<td>${inlineMarkdown(row[cellIndex] || "")}</td>`).join("")}</tr>`).join("")
      }</tbody></table></div>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*[-*+]\s+/, ""));
        index += 1;
      }
      output.push(`<ul>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*\d+\.\s+/, ""));
        index += 1;
      }
      output.push(`<ol>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ol>`);
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote = [];
      while (index < lines.length && /^>\s?/.test(lines[index])) {
        quote.push(lines[index].replace(/^>\s?/, ""));
        index += 1;
      }
      output.push(`<blockquote>${quote.map((part) => `<p>${inlineMarkdown(part)}</p>`).join("")}</blockquote>`);
      continue;
    }

    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      output.push("<hr>");
      index += 1;
      continue;
    }

    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !startsReportBlock(lines, index)) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    output.push(`<p>${inlineMarkdown(paragraph.join(" "))}</p>`);
  }

  return output.join("");
}

function startsReportBlock(lines, index) {
  const line = lines[index];
  return /^(#{1,6})\s+/.test(line)
    || /^```/.test(line)
    || /^\s*[-*+]\s+/.test(line)
    || /^\s*\d+\.\s+/.test(line)
    || /^>\s?/.test(line)
    || /^\s*(---+|\*\*\*+|___+)\s*$/.test(line)
    || isTableHeader(lines, index);
}

function isTableHeader(lines, index) {
  return Boolean(
    lines[index]?.includes("|")
    && lines[index + 1]
    && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index + 1]),
  );
}

function tableCells(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
}

function inlineMarkdown(value) {
  return escapeHtml(value)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\[S(\d+)\]/g, '<span class="source-tag">S$1</span>');
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;",
  })[character]);
}

function autoSize() {
  elements.prompt.style.height = "auto";
  elements.prompt.style.height = `${Math.min(elements.prompt.scrollHeight, 160)}px`;
}

function scrollMessages() {
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

function statusLabel(status) {
  return ({ succeeded: "完成", failed: "失败", running: "运行中", skipped: "跳过", interrupted: "已中断", starting: "启动中", idle: "未运行" })[status] || status;
}

function taskShortName(task) {
  if (task === "market-briefing") return "市场简报";
  if (task === "portfolio-risk-check") return "持仓巡检";
  if (task === "ai-industry-chain") return "AI 产业链";
  return state.dashboard?.tasks.find((item) => item.task === task)?.title || "自定义研究";
}

function modeLabel(mode) {
  return ({ "pre-market": "早盘", intraday: "盘中", close: "收盘", hourly: "小时巡检", research: "独立研究" })[mode] || mode;
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

function formatDate(value) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(value));
}

function formatCost(value, currency = "USD") {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "—";
  return new Intl.NumberFormat("zh-CN", {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 6,
    maximumFractionDigits: 6,
  }).format(amount);
}

function relativeTime(value) {
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} 小时前`;
  return `${Math.round(minutes / 1440)} 天前`;
}

function toDateTimeLocal(date) {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function formatPurchaseDate(value) {
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(value));
}

function formatQuantity(value) {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 }).format(value);
}

function renderAtrStop(position) {
  return position.atrStopLoss == null ? "—" : formatPrice(position.atrStopLoss);
}

function formatMoneyAmount(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const amount = Number(value);
  const absolute = Math.abs(amount);
  if (absolute >= 100_000_000) return `${(amount / 100_000_000).toFixed(2)}亿`;
  if (absolute >= 10_000) return `${(amount / 10_000).toFixed(2)}万`;
  return amount.toFixed(2);
}

function renderMainFlow(position) {
  const amount = formatMoneyAmount(position.mainNetInflow);
  if (position.mainNetInflowKind !== "southbound" || position.mainNetInflow == null) return amount;
  const asOf = position.mainNetInflowAsOf ? ` · ${position.mainNetInflowAsOf}` : "";
  return `<span title="南向净买入${asOf}">${amount}</span><small class="flow-kind">南向</small>`;
}

function renderPriceAlerts(position) {
  const rows = [];
  if (position.alertAbove != null) {
    const hit = position.latestPrice != null && position.latestPrice >= position.alertAbove;
    rows.push(`<small class="${hit ? "alert-hit" : ""}">上涨至 ${formatPrice(position.alertAbove)}${hit ? " · 已触发" : ""}</small>`);
  }
  if (position.alertBelow != null) {
    const hit = position.latestPrice != null && position.latestPrice <= position.alertBelow;
    rows.push(`<small class="${hit ? "alert-hit" : ""}">下跌至 ${formatPrice(position.alertBelow)}${hit ? " · 已触发" : ""}</small>`);
  }
  return rows.length > 0 ? rows.join("") : `<small>未设置</small>`;
}

function optionalAlertPrice(selector) {
  const raw = document.querySelector(selector).value.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error("预警价必须是大于 0 的数字");
  return value;
}

function formatPrice(value, maximumFractionDigits = 4) {
  return new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits }).format(value);
}

function formatChange(value) {
  if (value == null) return "—";
  return `${value >= 0 ? "+" : ""}${Number(value).toFixed(2)}%`;
}

function changeClass(value) {
  if (value == null || Number(value) === 0) return "";
  return Number(value) > 0 ? "positive" : "negative";
}

function riskLabel(value) {
  return ({ normal: "正常", warning: "警告", critical: "严重", unchecked: "待巡检" })[value || "unchecked"];
}

function toolLabel(name) {
  return ({
    list_research_tasks: "正在读取研究任务列表",
    list_task_runs: "正在读取任务运行记录",
    get_task_run: "正在读取任务报告",
    query_a_share_main_fund_flow: "正在查询东方财富主力资金",
    query_futu_market: "正在查询 Futu 行情",
    query_market_daily_history: "正在查询历史行情",
    render_chat_chart: "正在生成图表",
    query_futu_news: "正在查询 Futu 资讯",
    query_hk_southbound_flow: "正在查询港股南向资金",
    run_futu_cli: "正在查询富途 CLI",
    fetch_futu_skill_content: "正在读取富途资讯",
    list_available_skills: "正在检查已安装 Skills",
    read_skill: "正在加载研究 Skill",
    save_research_report: "正在保存研究报告",
  })[name] || `正在使用 ${name}`;
}

let toastTimer;
function showToast(message) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.hidden = false;
  toastTimer = setTimeout(() => { elements.toast.hidden = true; }, 3200);
}
