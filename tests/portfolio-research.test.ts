import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InvestmentDatabase } from "../src/storage/database.js";
import { setupPortfolioTasks } from "../src/portfolio/setup.js";
import { getTaskSettings } from "../src/tasks/task-settings.js";
import { loadConfig } from "../src/config.js";
import { runPortfolioRiskCheck } from "../src/portfolio/risk-check.js";
import { prepareResearch, researchId, review, scorecard, type Signal } from "../src/portfolio/research.js";
import * as agents from "../src/agent/create-investment-agent.js";
import { runCustomTask } from "../src/tasks/run-custom-task.js";
import * as futu from "../src/market/futu-client.js";

const config = loadConfig({ TRACING_ENABLED:"false", MACOS_NOTIFICATIONS_ENABLED:"false" });
const now = new Date("2026-12-18T08:30:00Z");
const position = { symbol:"02513.HK", quantity:100, purchasedAt:"2026-01-01T00:00:00Z", costBasis:744 };
const bar = (date:string, close:number) => ({date,close,open:close,high:close+1,low:close-1,volume:100});
describe("portfolio split",()=>{
  it("migrates only legacy prompt and retains schedule and disabled status",()=>{
    const db = new InvestmentDatabase(":memory:");
    const old = getTaskSettings(db,"portfolio-risk-check");
    db.saveTaskConfiguration(old.task,{...old,enabled:false,prompt:"旧版研究模板 操作建议只能是买入、持有或卖出，必须三选一"},0);
    setupPortfolioTasks(db);
    setupPortfolioTasks(db);
    expect(getTaskSettings(db,old.task)).toMatchObject({revision:2,times:old.times,enabled:false});
    expect(getTaskSettings(db,researchId)).toMatchObject({revision:1,enabled:false,times:[{time:"16:30",mode:"research"}]});
    db.close();
  });
  it("skips a missing quote warning and excludes the current run from the comparison",()=>{
    const db = new InvestmentDatabase(":memory:");
    try {
      const {id:positionId} = db.createPosition(position);
      const save = (checkedAt:string, price?:number) => {
        const runId=db.startRun({task:"portfolio-risk-check",mode:"hourly",scheduledAt:checkedAt,idempotencyKey:checkedAt});
        db.savePositionRiskCheck({runId,positionId,checkedAt,
          ...(price ? {currentPrice:price,mainNetInflow:86541500} : {}),
          severity:price?"critical":"warning",signals:[],
          rawData:{evidence:[{row:{asOf:"2026-12-18 00:00:00"}}]}});
      };
      const first="2026-12-18T08:00:00Z", current="2026-12-20T14:46:00Z";
      save(first,510);
      save("2026-12-20T14:14:00Z");
      save(current,511);
      expect(db.previousPricedRisk(positionId,first)).toBeNull();
      expect(db.previousPricedRisk(positionId,current)).toMatchObject({
        checkedAt:first,quoteDay:"2026-12-18",severity:"critical",price:510,mainNetInflowWan:8654.15,
      });
    } finally {db.close();}
  });
  it("keeps original assessment through early invalidation and adjusted prices",()=>{
    const s:Signal = {symbol:"02513.HK",day:"2026-12-11",version:1,run:"a",price:100,atr:5,direction:"偏强",thesis:"x",counter:"y",done:false};
    const bars = [50,46,49,50,52,53,45].map((price,i)=>bar("2026-12-"+[11,14,15,16,17,18,21][i],price));
    const end = review(s,bars);
    expect(end).toMatchObject({invalid:"2026-12-14",asOf:"2026-12-18",done:true});
    expect(end.change).toBeCloseTo(6);
    expect(scorecard([end],"2026-12-18")).toContain("命中 1/1");
    const db = new InvestmentDatabase(":memory:");
    db.saveResearchSignals([s,end,{...s,run:"b"}]);
    expect(db.researchHistory()).toEqual([end]);
    db.close();
  });
  it("isolates cost, freezes first judgment and deduplicates reruns",async()=>{
    const db = new InvestmentDatabase(":memory:");
    db.createPosition(position);
    vi.spyOn(futu,"queryFutuMarket").mockResolvedValue({source:"futuapi",rows:[]});
    vi.spyOn(futu,"queryFutuHistoryKline").mockResolvedValue(Array.from({length:18},(_,i)=>bar("2026-12-"+String(i+1).padStart(2,"0"),100)));
    try {
      const research = await prepareResearch(db,config,now,1,"a");
      expect(research.input).not.toMatch(/744|costBasis|quantity/);
      const answer = "## 分析\n| 02513.HK | 2026-12-18 | 偏强 | 3 | 跌破平台 | 支撑 | 反证 |";
      const {report,additions} = research.render(answer);
      expect(report).toContain(answer);
      expect(additions[0]).toMatchObject({horizon:3,condition:"跌破平台"});
      db.saveResearchSignals(additions);
      const rerun = await prepareResearch(db,config,new Date("2026-12-20T02:00Z"),1,"b");
      expect(rerun.render(answer).additions).toHaveLength(0);
      expect(rerun.render("周末新增公告").report).toContain("周末新增公告");
    } finally { vi.restoreAllMocks(); db.close(); }
  });
  it("persists risk before model failure and retries missing quotes",async()=>{
    const db = new InvestmentDatabase(":memory:");
    db.createPosition(position);
    const dir = await mkdtemp(path.join(tmpdir(),"risk-"));
    let calls=0;
    let saved=false;
    try {
      const result = await runPortfolioRiskCheck({config,database:db,now,reportDirectory:dir,
        queryMarket: async()=>({source:"futuapi",rows:[{symbol:position.symbol,requestedSymbol:position.symbol,currentPrice:++calls===1?0:400,asOf:"2026-12-18",raw:{}}]}),
        explainRisk:async()=>{saved=db.listPositions()[0]?.severity==="critical";throw new Error("offline");}
      });
      expect(calls).toBe(2);
      expect(saved).toBe(true);
      expect(await readFile(result.reportPath,"utf8")).toContain("模型解读不可用");
    } finally { db.close(); await rm(dir,{recursive:true,force:true}); }
  });
  it("keeps weekend news and runs research even without daily bars",async()=>{
    const db = new InvestmentDatabase(":memory:");
    setupPortfolioTasks(db);
    db.createPosition({...position,alertBelow:500});
    const dir = await mkdtemp(path.join(tmpdir(),"weekend-"));
    const answer = "## 复核\n港股通净买入与净卖出，内部人士买入。";
    const prompt = vi.fn(async()=>{});
    vi.spyOn(agents,"createInvestmentAgent").mockResolvedValue({
      state:{messages:[{role:"assistant",content:[{type:"text",text:answer}]}]},
      prompt, subscribe:()=>()=>{},abort:()=>{},
    } as unknown as Awaited<ReturnType<typeof agents.createInvestmentAgent>>);
    vi.spyOn(futu,"queryFutuHistoryKline").mockResolvedValue([]);
    try {
      const options = {config,database:db,reportDirectory:dir};
      const risk = await runPortfolioRiskCheck({...options,now:new Date("2026-12-20T14:14Z"),
        queryMarket:async()=>({source:"futuapi",rows:[{symbol:position.symbol,requestedSymbol:position.symbol,currentPrice:400,asOf:"2026-12-18",raw:{}}]})});
      const report = await readFile(risk.reportPath,"utf8");
      expect(report).toContain(answer);
      expect(report).toContain("2026-12-18");
      expect(db.listPositions()[0]?.alertBelowFiredAt).toBeNull();
      for (let i=0;i<2;i++) {
        const result = await runCustomTask({...options,task:researchId,force:true});
        expect(await readFile(result.reportPath,"utf8")).toContain(answer);
      }
      expect(prompt).toHaveBeenCalledTimes(3);
    } finally { vi.restoreAllMocks(); db.close(); await rm(dir,{recursive:true,force:true}); }
  });
});
