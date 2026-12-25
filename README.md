# Livermore

[English](README.en.md)

**Livermore 是跑在自己电脑上的长期投资研究 Agent。** 给自己管理几只到几十只持仓、没空每天翻行情和新闻的个人投资者。

它按你设定的日程盯盘、巡检持仓风险、追踪投资主题，把简报发到 macOS 通知、飞书或企业微信。持仓、对话、报告和研究过程默认留在本机，随时可以回看。只做研究与提醒，不连接券商账户、不下单。

[下载 macOS 版](https://github.com/fishisnow/livermore/releases/download/v0.1.0/Livermore-0.1.0-arm64.dmg) · [官网](https://www.fishisnow.cn/livermore/) · [架构说明](docs/ARCHITECTURE.md)

| 持仓风险看板 | 主题雷达 |
| --- | --- |
| [![持仓风险看板](docs/images/portfolio.png)](docs/images/portfolio.png) | [![主题雷达](docs/images/radar.png)](docs/images/radar.png) |

## 为什么是本地？

- 持仓、对话、报告和 Trace 默认保存在这台电脑。模型与行情查询按配置联网。
- 市场简报、持仓巡检和 AI 产业链日报按你设定的时间运行，之后可以追问任意一份报告。
- 每次任务都保留运行记录。界面可查看启用的 Skills、MCP 和数据连接，方便复核来源与风险结论。[研究能力界面](docs/images/capabilities.png)

## 你能用它做什么

### 研究对话

像聊天一样问市场、持仓或研究报告。会话保存在本地，可以随时接着聊；模型侧可以使用行情、新闻、资金流等研究能力回答问题。

![Livermore 研究对话](docs/images/chat.png)

### 指数与大盘

一眼看美股、A 股、港股主要指数的点位、涨跌、成交额、主力净流入，以及分时和趋势摘要。

![指数大盘](docs/images/indices.png)

### 持仓风险看板

手工维护持仓（代码、数量、买入时间、成本），界面展示最新价、盈亏、主力净流入、分时、趋势与风险状态。定时巡检会给出警告 / 严重提示，并附操作建议供人工复核。

### 主题雷达

把关心的投资主题挂进雷达：系统按日程检查公开信息，标出叙事转向、预期变化和新证据，方便持续跟踪而不是一次性搜索。

### 政治风险预警

跟踪政治事件与政策进程。关联 Polymarket 后，可查看不利结果的隐含概率变化，并结合最新研判和潜在资产影响复核风险。

### 定时研究任务

内置市场简报、AI 产业链日报、持仓风险巡检等任务，也可以自建研究 Prompt 与运行时间。每次运行都会留下报告和执行记录。

![定时任务](docs/images/tasks.png)

### 市场图表

涨跌家数、恐惧指数、FED 风险溢价、国家队净买入、行业全景等，把当日市场情绪收成一张工作台。

![市场图表](docs/images/charts.png)

### 消息与触达

任务完成后，可通过 macOS 通知、飞书机器人或企业微信推送摘要；飞书里也可以直接和 Livermore 对话、订阅日报。完整报告仍保存在本机。

## 快速开始

### macOS 桌面应用（推荐）

1. [下载 Apple 芯片版 DMG](https://github.com/fishisnow/livermore/releases/download/v0.1.0/Livermore-0.1.0-arm64.dmg)（macOS 14+），打开后将 Livermore 拖入「应用程序」
2. 首次启动可导入已有项目，或全新使用
3. 在 **Livermore → 设置** 中配置模型（可用 Cursor 订阅，或 DeepSeek 等 API Key）
4. 需要持仓行情时，本机启动并登录 Futu OpenD

本机构建并覆盖安装：

```bash
npm run desktop:update
```

详细安装、数据目录与后台运行说明见 [桌面版说明](docs/MACOS.md)。

### 命令行 / Web

需要 Node.js 22.19+。一键安装依赖、后台服务与定时任务，并打开界面：

```bash
node bin/install.mjs
livermore
```

未安装桌面版时，会打开本地 Agent Web（默认 `http://127.0.0.1:4310`）。

常用命令：

```bash
livermore status
livermore run market
livermore run ai
livermore run portfolio
livermore runs
```

## 默认节奏（可改）

- **每日市场简报**：工作日上午 / 午间 / 收盘附近
- **AI 产业链日报**：工作日早晚
- **持仓风险巡检**：工作日盘中与收盘前

具体时间、启停和 Prompt 都可在「定时任务」里调整。电脑休眠或关机期间不保证触发。

## 了解更多

- [架构说明](docs/ARCHITECTURE.md) — 任务流水线、存储与 Trace
- [桌面版说明](docs/MACOS.md) — 安装、签名、数据位置与后台运行

---

Livermore 输出仅供研究参考，不构成投资建议。
