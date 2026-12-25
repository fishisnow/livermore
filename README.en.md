# Livermore

[简体中文](README.md)

**Livermore is a local-first AI agent for long-term investment research.** It’s for individual investors who maintain their own portfolios and want a regular review without spending every morning sorting through market data and news.

Schedule market briefings, portfolio risk checks, and thematic research. Get summaries on macOS, Feishu, or WeCom, then revisit the full reports and traces on your own computer. Livermore supports research and alerts. It does not access brokerage accounts or place trades.

[Download for macOS](https://github.com/fishisnow/livermore/releases/download/v0.1.0/Livermore-0.1.0-arm64.dmg) · [Website](https://www.fishisnow.cn/livermore/) · [Architecture (Chinese)](docs/ARCHITECTURE.md)

| Portfolio risk dashboard | Thematic radar |
| --- | --- |
| [![Portfolio risk dashboard](docs/images/portfolio.png)](docs/images/portfolio.png) | [![Thematic radar](docs/images/radar.png)](docs/images/radar.png) |

## Why run it locally?

- **Keep a research record.** Positions, conversations, reports, and execution traces are stored locally by default. Model requests and external data lookups use the services you configure.
- **Keep a regular schedule.** Set when to run market briefings, portfolio reviews, and AI supply-chain research. Reopen a report and ask follow-up questions when you need it.
- **Review the evidence.** Inspect task history, enabled Skills, MCP connections, and data sources. Review risk findings before acting on them.

## What you can do

- **Research conversations.** Ask about a market move, a holding, or a report. Resume prior conversations and use configured tools for quotes, news, and fund flows.
- **Market overview.** Track major U.S., mainland China, and Hong Kong indices. Review price moves, turnover, fund flows, and intraday trends where available. Use market charts to explore breadth, sentiment, and sectors.
- **Portfolio risk checks.** Enter positions and cost basis manually. View prices, performance, and fund flows, then review findings from scheduled risk checks.
- **Thematic radar.** Track an investment theme over time and see changes in the narrative, expectations, and supporting evidence.
- **Political risk alerts.** Follow policy milestones and research potential effects on assets. Link a Polymarket market to review changes in its implied probability alongside the event research.
- **Scheduled research.** Run the built-in market briefing, AI supply-chain briefing, or risk checks. Write your own research prompts and choose run times. Each run saves a report and execution history.
- **Notifications.** Get task summaries via macOS notifications, Feishu, or WeCom. The Feishu bot also supports conversations and subscriptions to briefings.

![Research conversation in Livermore](docs/images/chat.png)

## Quick start

### macOS desktop app

1. [Download the Apple Silicon DMG](https://github.com/fishisnow/livermore/releases/download/v0.1.0/Livermore-0.1.0-arm64.dmg) for macOS 14 or later. Open it and drag Livermore into Applications.
2. Import an existing workspace or start with an empty one. In **Livermore → Settings**, configure an AI provider such as DeepSeek with an API key, or connect a Cursor subscription.
3. Install, launch, and sign in to Futu OpenD locally if you want portfolio quotes.

The published DMG uses an ad-hoc signature and has not been notarized by Apple. See the [macOS guide (Chinese)](docs/MACOS.md) for first launch, source builds, local storage, and running tasks in the background.

To build and install the desktop app from a checkout on macOS, install Node.js 22.19+ and Xcode Command Line Tools, then run:

```bash
npm ci
npm run desktop:update
```

### Command line and local Web app

Install Node.js 22.19 or later. In a checkout, run:

```bash
node bin/install.mjs
livermore
```

If the desktop app is unavailable, `livermore` opens the local Web workspace at `http://127.0.0.1:4310`. Common commands:

```bash
livermore status
livermore run market
livermore run ai
livermore run portfolio
livermore runs
```

## Default schedule

The default weekday schedule covers market briefings in the morning, midday, and near the close, AI supply-chain briefings in the morning and evening, and portfolio risk checks during the session and near the close. Edit the prompts, times, and enabled days in Scheduled Tasks. A sleeping or powered-off computer may miss scheduled runs.

## Further reading

- [Architecture (Chinese)](docs/ARCHITECTURE.md) for the task pipeline, storage, and traces.
- [macOS guide (Chinese)](docs/MACOS.md) for installation and background operation.

Livermore outputs are for research and do not constitute investment advice.
