import { chartFromToolResult, proactiveChartInstructions, reportChartMarkerPattern, type ChatChartBlock, type ChatOutputBlock } from "../tools/chart-tools.js";

export const reportChartInstructions = `${proactiveChartInstructions}把工具返回的图表标记独立放在最终 Markdown 的插图位置，并在正文说明图中的重点。`;

export function collectReportCharts(messages: readonly unknown[]): ChatChartBlock[] {
  return messages.map(chartFromToolResult).filter((chart) => chart !== undefined);
}

export function stripReportChartMarkers(markdown: string): string {
  return markdown.replace(reportChartMarkerPattern, "");
}

export function reportOutputBlocks(markdown: string, charts: readonly ChatChartBlock[]): ChatOutputBlock[] {
  const remaining = new Map(charts.map((chart) => [chart.id, chart]));
  const blocks: ChatOutputBlock[] = [];
  let text = "";
  let offset = 0;
  for (const match of markdown.matchAll(reportChartMarkerPattern)) {
    text += markdown.slice(offset, match.index);
    offset = match.index + match[0].length;
    const id = match[1]!;
    const chart = remaining.get(id);
    if (chart) {
      if (text.trim()) blocks.push({ type: "markdown", text });
      blocks.push(chart);
      text = "";
      remaining.delete(id);
    }
  }
  text += markdown.slice(offset);
  if (text.trim()) blocks.push({ type: "markdown", text });
  return [...blocks, ...remaining.values()];
}
