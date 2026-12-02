"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Scheduler, occurrence, windowsVault } = require("../dist/mumu-schedule.cjs");

const cn = text => Date.parse(text + "+08:00");
const preset = { mode: "daily", targets: [{ kind: "mainline", stage: "13-20E" }], count: 1, candy: false };

const preLogin = {state:"blocked",message:"登录后的主界面尚未识别",completed:0,freeCompleted:0,extraCompleted:0,
  freeBefore:null,freeRemaining:null,analysisDay:"2026-11-26",materialResults:[],
  phases:{login:{state:"unverified",message:"未开启任何挑战"},closeEmulator:{state:"skipped"}}};

const partialDaily = {
  state:"incomplete",message:"免费券待复核",analysisDay:"2026-11-26",freeBefore:2,freeRemaining:null,
  freeCompleted:1,completed:2,extraCompleted:0,materialResults:[{state:"insufficient",completed:2}],
  phases:{login:{state:"done"},freeAnalysis:{state:"unverified",message:"未确认本游戏日意志解析 07 剩余免费次数。"},
    material:{state:"done"},wilderness:{state:"done"},dailyTasks:{state:"skipped"},weeklyTasks:{state:"done"},
    jukebox:{state:"unverified"},focus:{state:"skipped"},logout:{state:"done"},closeEmulator:{state:"skipped"}}
};

test("scoped continuation uses one timer, immutable material totals and cumulative free victories",t=>{
  const {state,service,options}=setup(t,"2026-11-26T11:58");
  service.save({id:"p",preset:{...preset,closeEmulator:true},credentials:{account:"demo",password:"secret"}});
  state.now=cn("2026-11-26T12:00");service.tick();service.finish(partialDaily);
  const [p]=service.list();
  assert.equal(p.canResume,true);assert.equal(p.canRetry,false);
  assert.deepEqual(p.resumePhases,["freeAnalysis","jukebox","logout","closeEmulator"]);
  assert.throws(()=>service.retry("p"));
  const booked=service.retry("p","resume")[0];
  assert.throws(()=>service.retry("p","resume"));
  assert.equal(booked.canResume,false);assert.equal(state.launches.length,1);
  const restored=new Scheduler(options);
  state.now=Date.parse(booked.lastRun.retryAt);restored.tick();restored.tick();
  assert.equal(state.launches.length,2);
  const [,credentials,resume]=state.launches[1];
  assert.equal(credentials.account,"demo");
  assert.deepEqual(resume.steps,p.resumePhases);
  assert.equal(resume.previous.freeCompleted,1);
  assert.equal(resume.previous.materialResults[0].completed,2);
  restored.finish({state:"done",completed:0,freeCompleted:2,freeRemaining:0,
    phases:{login:{state:"done"},freeAnalysis:{state:"done"},jukebox:{state:"done"},logout:{state:"done"},closeEmulator:{state:"done"}}});
  const r=restored.list()[0].lastRun;
  assert.equal(r.state,"done"); assert.equal(r.freeCompleted,2);assert.equal(r.completed,2);
  assert.deepEqual(r.materialResults,partialDaily.materialResults);
  assert.deepEqual(r.phases.wilderness,partialDaily.phases.wilderness);
  assert.equal(r.previousAttempts[0].freeCompleted,1);assert.equal(r.source,"resume");
  assert.equal(restored.list()[0].canResume,false);
});

test("daily continuation checks pending dream reports and skips settled revelry",t=>{
  const {state,service}=setup(t,"2026-11-26T11:58");
  service.save({id:"p",preset,credentials:{account:"demo",password:"secret"}});
  state.now=cn("2026-11-26T12:00");service.tick();
  service.finish({...partialDaily,phases:{...partialDaily.phases,
    dreamWeekly:{state:"pending"},revelry:{state:"done"}}});
  const [plan]=service.list();
  assert.ok(plan.resumePhases.includes("dreamWeekly"));
  assert.ok(!plan.resumePhases.includes("revelry"));
});

test("only an outstanding mailbox check can be resumed after all other daily checks",t=>{
  const {state, service}=setup(t,"2026-11-26T11:58");
  service.save({id:"p",preset,credentials:{account:"demo",password:"secret"}});
  state.now=cn("2026-11-26T12:00");service.tick();
  service.finish({...partialDaily,freeRemaining:0,freeCompleted:2,freeUncertainEntry:false,
    phases:{...partialDaily.phases,freeAnalysis:{state:"done"},jukebox:{state:"done"},
      mailbox:{state:"unverified",message:"已点击全部领取，附件状态待核实。"}}});
  assert.deepEqual(service.list()[0].resumePhases,["mailbox","logout"]);
  service.retry("p","resume");state.now+=60000;service.tick();
  assert.deepEqual(state.launches.at(-1)[2].steps,["mailbox","logout"]);
  service.finish({state:"done",phases:{login:{state:"done"},mailbox:{state:"skipped"},logout:{state:"done"}}});
  const receipt=service.list()[0].lastRun;
  assert.equal(receipt.state,"done");
  assert.equal(receipt.phases.mailbox.state,"skipped");
  assert.equal(receipt.completed,2);
});

test("daily continuation carries a verified manual limbo handoff and never launches another limbo battle",t=>{
  const {state,service}=setup(t,"2026-11-26T11:58");
  const limbo={enabled:true,manualFrom:5};
  assert.throws(()=>service.save({id:"r",preset:{mode:"limbo",limbo:{...limbo,testFloor:1}}}));
  service.save({id:"p",preset:{...preset,limbo},credentials:{account:"demo",password:"secret"}});
  state.now=cn("2026-11-26T12:00");service.tick();
  const wins=[{floor:4,half:2,team:2}];
  const progress={reason:"manual",floor:5,stars:0};
  service.finish({...partialDaily,limboReceipts:wins,limboCompleted:1,limboProgress:progress,
    phases:{...partialDaily.phases,limbo:{state:"manual"}}});
  const [row]=service.load();
  for (const invalid of [{reason:"unknown",floor:5},{reason:"manual",floor:4}]) {
    service.commit([{...row,lastRun:{...row.lastRun,limboProgress:invalid}}]);
    assert.equal(service.list()[0].canResume,false);
  }
  service.commit([row]);
  service.retry("p","resume");state.now+=60000;service.tick();
  const scope=state.launches.at(-1)[2];
  assert.deepEqual(scope.steps,["freeAnalysis","jukebox","logout"]);
  assert.deepEqual(scope.previous.limboProgress,progress);
  service.finish({state:"done",freeCompleted:2,freeRemaining:0,phases:{
    freeAnalysis:{state:"done"},jukebox:{state:"done"},login:{state:"done"},logout:{state:"done"}}});
  assert.deepEqual(service.list()[0].lastRun.limboReceipts,wins);
  assert.deepEqual(service.list()[0].lastRun.limboProgress,progress);
});

test("restart after a scheduled limbo win retains the checkpoint without another dispatch",t=>{
  const {state,service,options}=setup(t,"2026-11-26T11:58");
  service.save({id:"p",preset:{mode:"limbo",limbo:{enabled:true,manualFrom:5}}});
  state.now=cn("2026-11-26T12:00");service.tick();
  const win={floor:2,half:1,team:1};
  service.checkpoint({limboReceipts:[win],limboCompleted:1,limboProgress:{reason:"victory",floor:2,half:1},
    phases:{limbo:{state:"running"}},message:"已确认 EX-2 上半胜利。"});
  const restored=new Scheduler(options);restored.start();restored.stop();
  const saved=restored.list()[0].lastRun;
  assert.equal(saved.state,"interrupted");assert.deepEqual(saved.limboReceipts,[win]);
  assert.equal(saved.limboProgress.reason,"victory");assert.equal(state.launches.length,1);
});

test("failure before re-login keeps the previous same-account two-win record for a fresh zero-ticket check",t=>{
  const {state,service,options}=setup(t,"2026-11-26T11:58");
  service.save({id:"p",preset:{...preset,closeEmulator:true},credentials:{account:"demo",password:"secret"}});
  state.now=cn("2026-11-26T12:00");service.tick();
  service.finish({...partialDaily,freeBefore:2,freeCompleted:2,freeUncertainEntry:false,
    materialResults:[{stage:"13-20E",id:"stone",state:"insufficient",completed:2}]});
  service.retry("p","resume");state.now+=60000;service.tick();
  service.finish({state:"blocked",message:"当前停在胜利页"});
  const blocked=service.list()[0];
  assert.equal(blocked.lastRun.phases.login.state,"unverified");
  assert.equal(blocked.lastRun.previousAttempts.at(-1).phases.login.state,"done");
  assert.equal(blocked.canResume,true);
  service.retry("p","resume");state.now+=60000;service.tick();
  const failedLogin={state:"unverified",message:"本次登录尚未确认。"};
  service.finish({state:"blocked",phases:{login:failedLogin}});
  const restored=new Scheduler(options),row=restored.load()[0];
  assert.equal(restored.list()[0].canResume,true);
  assert.deepEqual(row.lastRun.phases.login,failedLogin);
  for(const change of [{freeCompleted:1},{freeUncertainEntry:true},{previousAttempts:[]},
    {previousAttempts:row.lastRun.previousAttempts.map(a=>({...a,day:"2026-11-25"}))}]){
    restored.commit([{...row,lastRun:{...row.lastRun,...change}}]);
    assert.equal(restored.list()[0].canResume,false);
  }
  restored.commit([row]);restored.retry("p","resume");state.now+=60000;restored.tick();
  const [,auth,scope]=state.launches.at(-1);
  assert.equal(auth.account,"demo");assert.equal(scope.previous.priorLoginVerified,true);
  assert.deepEqual(scope.previous.phases.login,failedLogin);
  assert.equal(scope.previous.freeCompleted,2);assert.equal(scope.previous.freeUncertainEntry,false);
  assert.deepEqual(scope.steps,["freeAnalysis","jukebox","logout","closeEmulator"]);
  const done=restored.finish({state:"done",freeCompleted:2,freeRemaining:0,freeUncertainEntry:false,
    phases:{login:{state:"done"},freeAnalysis:{state:"done"},jukebox:{state:"done"},
      logout:{state:"done"},closeEmulator:{state:"done"}}});
  assert.equal(done.state,"done");assert.equal(done.completed,2);assert.equal(done.freeRemaining,0);
});

test("unsettled material is never replayed and only an in-window guarded reading can confirm no entry",t=>{
  const rows=[{stage:"13-20E",completed:2,state:"insufficient",lastStageReading:{availableAP:9,costAP:25}},
    {stage:"14-20E",completed:2,state:"unverified",lastStageReading:{availableAP:34,costAP:25}}];
  const original={...partialDaily,completed:4,materialResults:rows,phases:{
    ...partialDaily.phases,material:{state:"unverified",message:"14-20E 结算未确认"}}};
  const proof={stage:"14-20E",completed:2,costAP:25,availableAP:10,noEntry:true,
    taskId:"200000088",observedAt:"2026-11-26T12:00:30+08:00"};
  for(const patch of [null,{stage:"13-20E"},{observedAt:"2026-11-26T11:58:59+08:00"},
    {availableAP:25},{completed:1},{costAP:26},{noEntry:false},{taskId:"bogus"},{}]){
    const {state,service}=setup(t,"2026-11-26T11:58");
    service.save({id:"p",preset:{...preset,closeEmulator:true},credentials:{account:"demo",password:"secret"}});
    state.now=cn("2026-11-26T12:00");service.tick();
    state.now+=60000;service.finish(original);
    const pending=service.list()[0];
    assert.equal(pending.canResume,true);
    assert.deepEqual(pending.resumePhases,["freeAnalysis","jukebox","logout","closeEmulator"]);
    service.retry("p","resume");state.now+=60000;service.tick();
    const scope=state.launches[1][2];
    assert.equal(scope.previous.startedAt,"2026-11-26T04:00:00.000Z");
    assert.equal(scope.previous.finishedAt,"2026-11-26T04:01:00.000Z");
    assert.deepEqual(scope.steps,pending.resumePhases);
    const merged=service.finish({state:"done",freeCompleted:2,freeRemaining:0,
      materialReview:patch && {...proof,...patch},
      phases:{login:{state:"done"},freeAnalysis:{state:"done"},jukebox:{state:"done"},
        logout:{state:"done"},closeEmulator:{state:"done"}}});
    const [row]=service.list(),r=row.lastRun;
    const ok=patch && !Object.keys(patch).length;
    assert.deepEqual(r.previousAttempts[0].materialResults,rows);
    assert.deepEqual(r.previousAttempts[0].phases.material,original.phases.material);
    assert.equal(merged.state,ok ? "done":"incomplete");assert.equal(r.state,merged.state);
    assert.equal(r.completed,4);assert.equal(r.freeCompleted,2);assert.equal(row.canResume,false);
    assert.equal(r.phases.material.state,ok ? "done":"unverified");
    assert.equal(r.materialResults[1].state,ok ? "insufficient":"unverified");
    if(ok){
      assert.equal(r.materialResults[1].originalState,"unverified");
      assert.equal(r.materialResults[1].lastStageReading.availableAP,10);
      assert.equal(r.materialReview.taskId,proof.taskId);
    } else {
      assert.deepEqual(r.materialResults,rows);assert.equal(r.materialReview,undefined);
    }
  }
});

test("continuation refuses ambiguous spending and never converts failed continuation to full-order auto retry",t=>{
  const {state,service}=setup(t,"2026-11-26T11:58");
  service.save({id:"p",preset,credentials:{account:"demo",password:"secret"}});
  state.now=cn("2026-11-26T12:00");service.tick();service.finish(partialDaily);
  const [row]=service.load();
  for(const patch of [{freeUncertainEntry:true},{materialResults:[{state:"unverified",completed:2}]},
    {phases:{...partialDaily.phases,login:{state:"unverified"}}},{freeCompleted:3},{analysisDay:"yesterday"}]){
    service.commit([{...row,lastRun:{...row.lastRun,...patch}}]);
    assert.throws(()=>service.retry("p","resume"));
  }
  service.commit([row]);service.retry("p","resume");state.now+=60000;service.tick();
  service.finish({state:"blocked",completed:0,freeCompleted:0,retryBeforeStart:true,message:"设备离线"});
  const failed=service.list()[0].lastRun;
  assert.equal(failed.completed,2);assert.equal(failed.freeCompleted,1);assert.equal(failed.retryAt,undefined);
  state.now+=300000;service.tick();assert.equal(state.launches.length,2);
});

test("a verified pre-login failure can be rebooked on the original timer once, with durable attempt receipts",t=>{
  const {state,options,service} = setup(t,"2026-11-26T11:58");
  service.save({id:"only",preset});
  state.now=cn("2026-11-26T12:04:27");
  service.tick();service.finish(preLogin);
  assert.equal(service.list()[0].canRetry,true);
  state.busy=true;assert.throws(()=>service.retry("only"));state.busy=false;
  const [scheduled]=service.retry("only");
  assert.equal(scheduled.lastRun.retryAt,"2026-11-26T04:06:00.000Z");
  assert.equal(scheduled.nextRunAt,scheduled.lastRun.retryAt);
  assert.equal(scheduled.canRetry,false);assert.throws(()=>service.retry("only"));
  assert.equal(state.launches.length,1);
  const restored = new Scheduler(options);
  state.now=cn("2026-11-26T12:05:59");restored.tick();
  assert.equal(state.launches.length,1);
  state.now+=1000;restored.tick();restored.tick();
  assert.equal(state.launches.length,2);
  assert.throws(()=>restored.retry("only"));
  restored.finish({state:"done",completed:1});
  const [done]=restored.list();
  assert.equal(done.id,"only");assert.equal(done.time,"12:00");assert.equal(done.lastRun.attempts,2);
  assert.equal(done.lastRun.source,"manualRetry");
  assert.deepEqual(done.lastRun.previousAttempts[0].phases,preLogin.phases);
  assert.equal(done.lastRun.previousAttempts[0].message,preLogin.message);
  assert.throws(()=>restored.retry("only"));
});

test("material reads, reward steps, login success, uncertain counters, changes and resets prohibit replay",t=>{
  const {state,service}=setup(t,"2026-11-26T11:58");
  service.save({id:"p",preset});
  state.now=cn("2026-11-26T12:00");service.tick();service.finish(preLogin);
  const [row]=service.load(), before=row.lastRun;
  for (const patch of [{completed:1},{extraCompleted:1},{freeCompleted:1},{freeBefore:0},{state:"done"},
      {phases:{}},{phases:{login:{state:"done"}}},{phases:{...before.phases,wilderness:{state:"running"}}},
      {materialResults:[{completed:0}]},{materialResults:undefined},{limboReceipts:[{}]}]) {
    service.commit([{...row,lastRun:{...before,...patch}}]);
    assert.throws(()=>service.retry("p"));
  }
  service.commit([row]);service.toggle("p",false);assert.throws(()=>service.retry("p"));
  service.commit([row]);service.save({id:"p",preset,editExisting:true});assert.throws(()=>service.retry("p"));
  service.commit([row]);
  state.now=cn("2026-11-27T03:59:01");assert.throws(()=>service.retry("p"));
  state.now=cn("2026-11-27T04:00:01");assert.throws(()=>service.retry("p"));
  assert.equal(state.launches.length,1);
});

function setup(t, initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "timekeeper-test-"));
  const file = path.join(dir, "schedules.json");
  t.after(() => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  });
  const state = { now: cn(initial), busy: false, launches: [] };
  const options = { file, clock: () => state.now, busy: () => state.busy,
    launch: (...args) => { state.launches.push(args); },
    vault: { seal: () => "encrypted_test_blob", open: () => ({ account: "demo", password: "secret" }) } };
  return { state, file, options, service: new Scheduler(options) };
}

test("a single execution copies the saved preset and login without changing its scheduled occurrence or receipt", t => {
  const {file,service} = setup(t,"2026-11-26T13:00");
  service.save({id:"one",preset,credentials:{account:"demo",password:"secret"}});
  service.toggle("one",false);
  const before=fs.readFileSync(file,"utf8");
  const sealed=service.profileTemplate("one");
  assert.equal(sealed.cipher,"encrypted_test_blob");
  assert.equal(sealed.sourcePlanId,"one");
  assert.deepEqual(sealed.preset,preset);
  const result=service.singleOrder("one");
  assert.deepEqual(result.credentials,{account:"demo",password:"secret"});
  result.preset.count=12;
  assert.equal(service.list()[0].preset.count,1);
  assert.equal(service.list()[0].enabled,false);
  assert.equal(fs.readFileSync(file,"utf8"),before);
  assert.throws(()=>service.singleOrder("missing"));
  service.save({id:"session",preset});
  assert.throws(()=>service.profileTemplate("session"));
});

test("04:00 Shanghai reset assigns times before and after midnight to the correct game day", () => {
  assert.deepEqual(occurrence("00:30", cn("2026-11-27T03:59")), {
    day: "2026-11-26", at: cn("2026-11-27T00:30"),
  });
  assert.deepEqual(occurrence("03:59", cn("2026-11-27T04:00")), {
    day: "2026-11-27", at: cn("2026-11-28T03:59"),
  });
});

test("default noon and explicit earlier time schedule from their next occurrence", t => {
  const { state, service } = setup(t, "2026-11-26T13:00");
  const [row] = service.save({ id: "first", preset });
  assert.equal(row.time, "12:00");
  assert.equal(Date.parse(row.nextRunAt), cn("2026-11-27T12:00"));
  service.tick();
  assert.equal(state.launches.length, 0);
  const [, added] = service.save({ id: "late", time: "00:30", preset });
  assert.equal(Date.parse(added.nextRunAt), cn("2026-11-27T00:30"));
  state.now = cn("2026-11-27T01:00");
  service.tick();
  assert.equal(state.launches.length, 1);
  assert.equal(service.list()[1].lastRun.day, "2026-11-26");
});

test("creating a plan seconds after its daily time waits for the next day", t => {
  const { state, service } = setup(t, "2026-11-26T12:00:01");
  const [row] = service.save({id:"just-missed",preset});
  service.tick();
  assert.equal(state.launches.length,0);
  assert.equal(Date.parse(row.nextRunAt),cn("2026-11-27T12:00"));
});

test("same-day catchup queues orders behind a manual job and preserves one receipt per schedule", t => {
  const { state, options, service } = setup(t, "2026-11-26T10:00");
  service.save({ id: "one", preset });
  service.save({ id: "two", preset });
  const rebooted = new Scheduler(options);
  state.now = cn("2026-11-26T15:00");
  state.busy = true;
  rebooted.start();
  rebooted.finish({ state: "done", message: "来自手动委托" });
  assert.equal(state.launches.length, 0);
  state.busy = false;
  rebooted.tick();
  rebooted.tick();
  assert.equal(state.launches.length, 1);
  rebooted.finish({ state: "done", completed: 6, freeCompleted: 2, message: "done" });
  rebooted.tick();
  assert.equal(state.launches.length, 2);
  rebooted.finish({ state: "incomplete", completed: 3, freeCompleted: 0, message: "partial" });
  rebooted.tick();
  rebooted.stop();
  const rows = new Scheduler(options).list();
  assert.deepEqual(rows.map(row => [row.lastRun.state, row.lastRun.completed]), [["done", 6], ["incomplete", 3]]);
});

test("missed historical days do not replay and a crash after durable dispatch never duplicates the job", t => {
  const { state, options, service } = setup(t, "2026-11-24T10:00");
  service.save({ id: "one", preset });
  state.now = cn("2026-11-26T03:59");
  service.tick();
  assert.equal(service.list()[0].lastRun.day, "2026-11-25");
  assert.equal(state.launches.length, 1);
  const afterCrash = new Scheduler(options);
  afterCrash.start();
  assert.equal(afterCrash.list()[0].lastRun.state, "interrupted");
  assert.equal(state.launches.length, 1);
  state.now = cn("2026-11-26T04:00");
  afterCrash.tick();
  assert.equal(state.launches.length, 1);
  state.now = cn("2026-11-26T12:00");
  afterCrash.tick();
  assert.equal(state.launches.length, 2);
  afterCrash.stop();
});

test("prevent accidental immediate run on re-enable and remove encrypted credentials with order", t => {
  const { state, file, service } = setup(t, "2026-11-26T08:00");
  service.save({ id: "one", time: "10:00", preset, credentials: { account: "demo", password: "secret" } });
  assert.equal(service.list()[0].loginMethod, "password");
  assert.ok(!JSON.stringify(service.list()).includes("encrypted_test_blob"));
  assert.ok(!/demo|secret/.test(fs.readFileSync(file, "utf8")));
  service.toggle("one", false);
  state.now = cn("2026-11-26T14:00");
  service.toggle("one", true);
  service.tick();
  assert.equal(state.launches.length, 0);
  state.now = cn("2026-11-27T10:00");
  service.tick();
  assert.deepEqual(state.launches[0][1], { account: "demo", password: "secret" });
  assert.throws(() => service.remove("one"));
  service.finish({ state: "done" });
  service.remove("one");
  assert.ok(!fs.readFileSync(file, "utf8").includes("encrypted_test_blob"));
});

test("invalid or corrupt records cannot start a task or silently overwrite the store", t => {
  const { file, options, service } = setup(t, "2026-11-26T08:00");
  assert.throws(() => service.save({ preset, time: "26:01" }));
  assert.throws(() => service.save({ preset: { ...preset, password: "secret" } }));
  fs.writeFileSync(file, "{");
  assert.throws(() => new Scheduler(options).save({ preset }));
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

test("explicit no-action device preflight backs off across restart; ambiguous blocks never retry", t => {
  const { state, options, service } = setup(t, "2026-11-26T08:00");
  service.save({ id: "plan", preset });
  state.now = cn("2026-11-26T12:00");
  service.tick();
  service.finish({ state:"blocked", retryBeforeStart:true, message:"模拟器离线" });
  assert.equal(Date.parse(service.list()[0].nextRunAt), cn("2026-11-26T12:05"));
  const rebooted = new Scheduler(options);
  rebooted.start();
  state.now = cn("2026-11-26T12:04");
  rebooted.tick();
  assert.equal(state.launches.length,1);
  state.now = cn("2026-11-26T12:05");
  rebooted.tick();
  assert.equal(state.launches.length,2);
  assert.equal(rebooted.list()[0].lastRun.attempts,2);
  rebooted.finish({state:"blocked",message:"战斗期间设备断开"});
  state.now = cn("2026-11-26T12:15");
  rebooted.tick();
  assert.equal(state.launches.length,2);
  assert.equal(Date.parse(rebooted.list()[0].nextRunAt),cn("2026-11-27T12:00"));
  rebooted.stop();
});

test("preflight backoff never carries a prior game-day order across 04:00", t => {
  const { state, service } = setup(t, "2026-11-26T22:00");
  service.save({ id:"night", time:"23:00", preset });
  state.now = cn("2026-11-27T03:58");
  service.tick();
  service.finish({state:"blocked",retryBeforeStart:true});
  assert.equal(Date.parse(service.list()[0].nextRunAt),cn("2026-11-27T23:00"));
  state.now = cn("2026-11-27T04:03");
  service.tick();
  assert.equal(state.launches.length,1);
});

test("Windows DPAPI round trips a synthetic password", { skip: process.platform !== "win32" }, () => {
  const credentials = { account: "synthetic", password: "test-only-测-界-%", sdkConsent: true };
  const protectedText = windowsVault.seal(credentials);
  assert.ok(!protectedText.includes("test-only"));
  assert.deepEqual(windowsVault.open(protectedText), credentials);
});

test("scheduled SDK consent stays in the encrypted account record and is replaced with that account", t => {
  const { file, options, state } = setup(t, "2026-11-26T09:00");
  const blobs = new Map();
  options.vault = {
    seal(values) { const id = "cipher-" + blobs.size; blobs.set(id,structuredClone(values)); return id; },
    open(id) { return structuredClone(blobs.get(id)); },
  };
  const scheduler = new Scheduler(options);
  const authorized = {account:"sample-one",password:"sample-password",sdkConsent:true};
  scheduler.save({id:"keep",preset,credentials:authorized});
  scheduler.save({id:"replace",preset,credentials:authorized});
  const other = {account:"sample-two",password:"different-password"};
  scheduler.save({id:"replace",preset,credentials:other});
  assert.doesNotMatch(fs.readFileSync(file,"utf8"), /sdkConsent|sample-one|sample-two|password/);
  state.now = cn("2026-11-26T12:00");
  const rebooted = new Scheduler(options);
  rebooted.tick();
  rebooted.finish({ state:"done" });
  rebooted.tick();
  assert.deepEqual(state.launches.map(call => call[1]), [authorized,other]);
});

test("editing keeps a paused plan and its cipher only on explicit retention", t => {
  const {service,file,state} = setup(t,"2026-11-26T09:00");
  const edit = {id:"plan",editExisting:true,retainCredentials:true,preset:{...preset,count:6},time:"13:20"};
  assert.throws(()=>service.save(edit),/不存在/);
  service.save({id:"plan",preset,credentials:{account:"demo",password:"example"}});
  service.toggle("plan",false);
  assert.throws(()=>service.save({...edit,credentials:{account:"",password:""}}),/同时提交/);
  const [row] = service.save(edit);
  assert.equal(row.enabled,false); assert.equal(row.nextRunAt,null); assert.equal(row.preset.count,6);
  assert.equal(row.loginMethod,"password"); assert.ok(!JSON.stringify(row).includes("encrypted_test_blob"));
  assert.ok(fs.readFileSync(file,"utf8").includes("encrypted_test_blob"));
  state.now=cn("2026-11-26T13:20"); service.tick(); assert.equal(state.launches.length,0);
  const [session] = service.save({...edit,retainCredentials:false,credentials:{account:"",password:""}});
  assert.equal(session.enabled,false); assert.equal(session.loginMethod,"session");
  assert.throws(()=>service.save(edit),/没有可沿用/);
});
