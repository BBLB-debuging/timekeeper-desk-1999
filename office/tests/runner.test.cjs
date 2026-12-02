"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const { readFileSync, mkdtempSync, unlinkSync, rmdirSync, existsSync } = fs;
const { tmpdir } = require("node:os");
const { Scheduler } = require("../dist/mumu-schedule.cjs");
const { join } = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const { runInNewContext } = require("node:vm");

// Exercise the actual request handler with an in-memory child in place of the game.
// This catches credentials leaking into either status, argv, or stop messages.
test("local orders, scheduling and receipts preserve gaming limits and credentials", async t => {
  const dist = join(__dirname, "../dist");
  let handler, args, child, clock = Date.parse("2026-11-26T10:00:00+08:00"), service;
  const dir = mkdtempSync(join(tmpdir(),"timekeeper-order-"));
  const file = join(dir,"schedule.json");
  const manualFile = join(dir,"last-manual-v1.json");
  const intakeFile = join(dir,"intake-v1.json");
  t.after(() => {
    for (const name of [file, manualFile, intakeFile]) if (existsSync(name)) unlinkSync(name);
    rmdirSync(dir);
  });
  const overrides = {
    "./mumu-emulator.cjs": {createEmulatorLauncher:() => async () => ({state:"online",message:"MuMu 已连接。"})},
    "./mumu-schedule.cjs": { Scheduler: class extends Scheduler {
      constructor(options) { super({...options, file, clock:()=>clock}); service = this; }
    } },
    "node:http": { createServer(fn) {
      handler = fn;
      return { on() {}, listen() {} };
    } },
    "node:child_process": { spawn(_python, values) {
      args = values;
      child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      return child;
    } },
    "node:fs": { ...fs, existsSync: () => true },
  };
  function boot() {
    runInNewContext(readFileSync(join(dist, "mumu-runner.cjs"), "utf8"), {
      __dirname: dist, Buffer, process: { argv: ["node", "runner", "m9a", "adb"], execPath:process.execPath, on() {} }, console,
      require: (name) => overrides[name] ?? require(name.startsWith("./") ? join(dist, name) : name),
    });
  }
  boot();
  const origin = "http://127.0.0.1:4799";
  async function request(url, body, token, from = origin) {
    const req = new PassThrough();
    Object.assign(req, { method: body ? "POST" : "GET", url,
      headers: { host: "127.0.0.1:4799", origin: from, "content-type": "application/json", "x-timekeeper-token": token } });
    req.end(body && JSON.stringify(body));
    let code, result;
    await handler(req, { writeHead(n) { code = n; }, end(s) { result = JSON.parse(s); } });
    return { code, result };
  }
  const token = (await request("/api/status")).result.token;
  const lookup={reference:"TZ-001122334455"};
  assert.equal((await request("/api/intake/import",lookup,"bad")).code,403);
  assert.equal((await request("/api/intake/import",lookup,token,"https://another.invalid")).code,403);
  assert.equal((await request("/api/intake/import",{...lookup,credentials:{}},token)).code,400);
  fs.writeFileSync(intakeFile,JSON.stringify({version:1,cursor:3,cards:[{id:lookup.reference,...lookup,state:"received",
    profileId:null,revision:1,accountAlias:"测试角色",preset:{targetIds:["110904:13-20E"],budget:"count",count:1,limboFrom:null}}]}));
  const imported=await request("/api/intake/import",{reference:"  "+lookup.reference.toLowerCase()+"  "},token);
  assert.equal(imported.code,200);
  assert.deepEqual(imported.result.cards.map(c=>[c.reference,c.accountAlias,c.state]),[[lookup.reference,"测试角色","received"]]);
  assert.equal(child,undefined);
  assert.equal((await request("/api/schedules/retry",{id:"missing"},"bad")).code,403);
  assert.equal((await request("/api/schedules/retry",{id:"missing"},token,"https://another.invalid")).code,403);
  assert.equal((await request("/api/schedules/retry",{id:"missing",preset:{}},token)).code,400);
  assert.equal((await request("/api/schedules/retry",{id:"missing"},token)).code,400);
  assert.equal((await request("/api/schedules/resume",{id:"missing"},"bad")).code,403);
  assert.equal((await request("/api/schedules/resume",{id:"missing",steps:["material"]},token)).code,400);
  assert.equal((await request("/api/schedules/resume",{id:"missing"},token)).code,400);
  const credentials = { account: "example-account", password: "synthetic-pass!123" };
  const lucid = {mode:"lucidscape",candy:false};
  const silence = {mode:"silence",candy:false};
  assert.equal((await request("/api/run",{...silence,count:2},token)).code,400);
  for (const verified of [false,true]) {
    assert.equal((await request("/api/run",silence,token)).code,202);
    await new Promise(resolve=>setImmediate(resolve));
    for (const phase of verified ? ["silence","silenceReturn"] : ["silenceReturn"]) {
      child.stdout.write("TIMEKEEPER "+JSON.stringify({phase,phaseState:"done"})+"\n");
    }
    child.stdout.write('TIMEKEEPER {"state":"done"}\n');
    child.emit("close",0);
    assert.equal((await request("/api/status")).result.state,verified ? "done" : "incomplete");
  }
  for (const extra of [{candy:true},{scheduled:true},{closeEmulator:true}]) {
    assert.equal((await request("/api/run",{...lucid,...extra},token)).code,400);
  }
  for (const hasReward of [false,true]) {
    assert.equal((await request("/api/run",lucid,token)).code,202);
    await new Promise(resolve=>setImmediate(resolve));
    for (const phase of ["lucid1","lucid2","lucid3","lucid4","lucidscape",...(hasReward ? ["lucidRewards"] : [])]) {
      child.stdout.write("TIMEKEEPER "+JSON.stringify({phase,phaseState:"done"})+"\n");
    }
    child.stdout.write('TIMEKEEPER {"state":"done"}\n');
    child.emit("close",0);
    assert.equal((await request("/api/status")).result.state,hasReward ? "done" : "incomplete");
  }
  const explore = {mode:"exploration",candy:false};
  for (const extra of [{...credentials},{candy:true},{scheduled:true},{closeEmulator:true},{savedLogin:{source:"schedule",id:"s1"}}])
    assert.equal((await request("/api/run",{...explore,...extra},token)).code,400);
  const stageIds = [1,5,6,7,9,13,14,15,16,18];
  assert.equal((await request("/api/run",{...explore,reviewStage:18},token)).code,409);
  assert.equal((await request("/api/run",{...explore,reviewStage:3},token)).code,400);
  assert.equal((await request("/api/run",explore,token)).code,202);
  const previous={event:"14101",mode:"explore",storyWins:0,exploreWins:4,storyScenes:0,rewards:0,
    confirmedExplorationStages:stageIds.slice(0,-1),rewardsChecked:false,lastStage:"18 安乐椅 · 探索",
    session:"a".repeat(64)};
  const gameDay=new Date(Date.now()+4*3600000).toISOString().slice(0,10);
  child.stdout.write("TIMEKEEPER "+JSON.stringify({state:"incomplete",phase:"exploration",phaseState:"unverified",
    analysisDay:gameDay,storyProgress:previous})+"\n");
  child.emit("close",0);
  assert.equal((await request("/api/status")).result.reviewExplorationStage,18);
  assert.equal((await request("/api/run",{...explore,reviewStage:16},token)).code,409);
  assert.equal((await request("/api/run",{...explore,reviewStage:18},token)).code,202);
  assert.deepEqual(JSON.parse(args[args.indexOf("--preset")+1]),{...explore,reviewStage:18,
    resultContext:{session:previous.session,victory:false}});
  const awarded={...previous,recoveredVictoryStage:18,confirmedExplorationStages:stageIds,rewards:1};
  child.stdout.write("TIMEKEEPER "+JSON.stringify({state:"incomplete",phase:"exploration",phaseState:"unverified",
    analysisDay:gameDay,storyProgress:awarded})+"\n");
  child.emit("close",0);
  assert.equal((await request("/api/status")).result.reviewExplorationRewards,true);
  assert.equal((await request("/api/run",{...explore,reviewStage:18},token)).code,202);
  assert.deepEqual(JSON.parse(args[args.indexOf("--preset")+1]).resultContext,
    {session:previous.session,victory:true,rewards:1});
  child.stdout.write('TIMEKEEPER {"state":"incomplete","phase":"exploration","phaseState":"unverified"}\n');
  child.emit("close",0);
  for (const checked of [stageIds.slice(0,3), stageIds]) {
    assert.equal((await request("/api/run",explore,token)).code,202);
    assert.equal(args.includes("--credentials-stdin"),false);
    assert.deepEqual(JSON.parse(args[args.indexOf("--preset")+1]),explore);
    const progress={event:"14101",mode:"explore",storyWins:0,exploreWins:1,storyScenes:0,rewards:0,
      confirmedExplorationStages:checked,rewardsChecked:true};
    child.stdout.write("TIMEKEEPER "+JSON.stringify({state:"done",phase:"exploration",phaseState:"done",storyProgress:progress})+"\n");
    child.emit("close",0);
    const saved=(await request("/api/status")).result;
    assert.equal(saved.state,checked.length===10 ? "done" : "incomplete");
    assert.deepEqual(saved.storyProgress,progress);
  }
  const order = { mode: "daily", target: { kind: "mainline", stage: "13-20E" },
    count: 999, budget: "all", candy: false, ...credentials };
  assert.equal((await request("/api/run", order, token, "https://sample.invalid")).code, 403);
  assert.equal((await request("/api/run", { ...order, candy: true }, token)).code, 400);
  assert.equal((await request("/api/run", { ...order, target: { kind: "resource", stage: "13-20E" } }, token)).code, 400);
  assert.equal((await request("/api/run", { ...order, account: "" }, token)).code, 400);
  assert.equal((await request("/api/run", { ...order, sdkConsent: "true" }, token)).code, 400);
  assert.equal((await request("/api/run", { ...order, sdkConsent: true, loginMethod: "session" }, token)).code, 400);
  assert.equal((await request("/api/run", { ...order, account:"", password:"", sdkConsent:true }, token)).code, 400);
  assert.equal((await request("/api/run", { ...order, closeEmulator:"true" }, token)).code,400);
  assert.equal((await request("/api/run", { mode:"target", target:order.target, count:1, candy:false, closeEmulator:true }, token)).code,400);
  const retest = {mode:"limbo", limbo:{enabled:true,manualFrom:5,testFloor:1}, closeEmulator:true, candy:false};
  for (const testFloor of [true,0,5,8,"1"]) {
    assert.equal((await request("/api/run",{...retest,limbo:{...retest.limbo,testFloor}},token)).code,400);
  }
  assert.equal((await request("/api/run",{...retest,scheduled:true},token)).code,400);
  assert.equal((await request("/api/run",{...order,limbo:retest.limbo},token)).code,400);
  assert.equal((await request("/api/schedules/save",{id:"retest",preset:retest},token)).code,400);
  assert.equal((await request("/api/profiles/save",{label:"单次",preset:retest,...credentials},token)).code,400);
  assert.equal((await request("/api/run",{...retest,...credentials},token)).code,202);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(args[args.indexOf("--node")+1],process.execPath);
  assert.deepEqual(JSON.parse(args[args.indexOf("--preset")+1]),retest);
  assert.deepEqual(JSON.parse(child.stdin.read().toString()),credentials);
  const day = new Date(Date.now()+4*3600000).toISOString().slice(0,10);
  child.stdout.write("TIMEKEEPER "+JSON.stringify({phase:"login",phaseState:"done",analysisDay:day})+"\n");
  child.stdout.write("TIMEKEEPER "+JSON.stringify({phase:"limbo",phaseState:"running",limboSession:"a".repeat(64),
    limboProgress:{reason:"reset",floor:1},limboReceipts:[]})+"\n");
  child.stdout.write('TIMEKEEPER {"phase":"limbo","phaseState":"running","limboProgress":{"reason":"entering","floor":1,"half":2}}\n');
  child.stdout.write('TIMEKEEPER {"phase":"limbo","phaseState":"running","limboReceipts":[{"floor":1,"half":1,"team":1}],"limboProgress":{"reason":"pending","floor":1,"half":2,"stars":3}}\n');
  const openReceipt = JSON.parse(readFileSync(manualFile,"utf8"));
  assert.equal(openReceipt.state,"incomplete");
  assert.equal(openReceipt.phases.limbo.state,"unverified");
  assert.equal(openReceipt.limboCompleted,1);
  child.stdout.write('TIMEKEEPER {"state":"incomplete","phase":"limbo","phaseState":"unverified","message":"保留现场"}\n');
  child.emit("close",0);
  assert.equal((await request("/api/status")).result.limboCompleted,1);
  assert.deepEqual(JSON.parse(readFileSync(manualFile,"utf8")).limboProgress,{reason:"pending",floor:1,half:2,stars:3});
  const offered = (await request("/api/status")).result;
  assert.equal(offered.canResumeLimbo,true);
  assert.equal((await request("/api/limbo/resume",{id:"other"},token)).code,400);
  assert.equal((await request("/api/limbo/resume",{id:offered.limboResumeId,receipts:[]},token)).code,400);
  assert.equal((await request("/api/run",{...retest,limboResume:{}},token)).code,400);
  assert.equal((await request("/api/limbo/resume",{id:offered.limboResumeId},token)).code,202);
  assert.equal((await request("/api/limbo/resume",{id:offered.limboResumeId},token)).code,409);
  const scope=JSON.parse(args[args.indexOf("--preset")+1]).limboResume;
  assert.equal(scope.resetConfirmed,true);assert.equal(scope.hadPossibleEntry,true);
  assert.equal(scope.entryHalf,2);
  assert.deepEqual(scope.receipts,[{floor:1,half:1,team:1}]);
  assert.deepEqual(JSON.parse(child.stdin.read().toString()),{account:"",password:""});
  child.stdout.write('TIMEKEEPER {"state":"incomplete","phase":"limbo","phaseState":"unverified"}\n');
  child.emit("close",0);
  const accepted = await request("/api/run", {...order, sdkConsent:true}, token);
  assert.equal(accepted.code, 202);
  assert.equal((await request("/api/run", order, token)).code, 409);
  for (const secret of Object.values(credentials)) {
    assert.ok(!JSON.stringify(accepted.result).includes(secret));
    assert.ok(!args.join(" ").includes(secret));
  }
  assert.ok(args.includes("--credentials-stdin"));
  assert.ok(!args.includes("--node"));
  assert.deepEqual(JSON.parse(child.stdin.read().toString()), {...credentials, sdkConsent:true});
  assert.ok(!args.join(" ").includes("sdkConsent"));
  assert.ok(!("sdkConsent" in accepted.result.preset));
  child.stdout.write('TIMEKEEPER {"phase":"freeAnalysis","phaseState":"done","freeCompleted":2,"completed":0,"message":"免费解析结算 2 次"}\n');
  const state = (await request("/api/status")).result;
  assert.equal(state.phases.freeAnalysis.state, "done");
  assert.equal(state.freeCompleted, 2);
  assert.equal(state.completed, 0);
  assert.equal((await request("/api/stop", {}, token)).code, 202);
  assert.equal(child.stdin.read().toString(), "stop\n");
  child.emit("close",0);
  const stopped = JSON.parse(readFileSync(manualFile,"utf8"));
  assert.equal(stopped.state,"stopped");
  assert.equal(stopped.phases.freeAnalysis.state,"done");
  assert.equal(stopped.freeCompleted,2);
  const targets = [
    {id:"110904:13-20E",kind:"mainline",stage:"13-20E"},
    {id:"110804:14-20E",kind:"mainline",stage:"14-20E"},
    {id:"115021:SL-02",kind:"insight",stage:"SL-02"},
  ];
  const preset = {mode:"daily",budget:"count",count:5,candy:false,targets,limbo:{enabled:true,manualFrom:5},storyProgress:true};
  const create = {id:"TK-0123456789ABCDEF", label:"合计五场", time:"12:00", preset };
  const retain = {...create,retainCredentials:true,editExisting:true};
  assert.equal((await request("/api/schedules/save",retain,token)).code,400);
  for (const conflict of [{account:""},{password:"x"},{sdkConsent:false},{loginMethod:"session"}]) {
    const result = await request("/api/schedules/save",{...retain,...conflict},token);
    assert.equal(result.code,400); assert.match(result.result.error,/同时提交/);
  }
  assert.equal((await request("/api/schedules/save",{...create,sdkConsent:true},token)).code,400);
  const saved = await request("/api/schedules/save",create,token);
  assert.equal(saved.code,200);
  assert.equal(saved.result.schedules[0].nextRunAt,"2026-11-26T04:00:00.000Z");
  const collision = await request("/api/schedules/save",{...create,createOnly:true,time:"19:23"},token);
  assert.equal(collision.code,409);
  assert.equal((await request("/api/schedules")).result.schedules[0].time,"12:00");
  const invalid = { ...create, preset:{...preset,targets:[targets[0],targets[0]]} };
  assert.equal((await request("/api/schedules/save",invalid,token)).code,400);
  const before = child;
  service.tick();
  assert.equal(child,before);
  clock = Date.parse("2026-11-26T12:00:02+08:00");
  service.tick();
  assert.notEqual(child,before);
  const scheduled = JSON.parse(args[args.indexOf("--preset")+1]);
  assert.equal(scheduled.keepSession,true);
  assert.equal(scheduled.scheduled,true);
  assert.deepEqual(scheduled.targets,targets.map((t,i)=>({...t,title:["13-20 命运的一截","14-20 叛逆的剑","星陨之所 Ⅱ"][i]})));
  assert.equal(scheduled.limbo.manualFrom,5);
  assert.equal(scheduled.storyProgress,true);
  const story={event:"14101",mode:"explore",storyWins:2,exploreWins:1,storyScenes:3,rewards:3,lastStage:"探索 03"};
  child.stdout.write("TIMEKEEPER "+JSON.stringify({phase:"storyProgress",phaseState:"done",message:"已核对主线与探索",storyProgress:{...story,private:"discard"}})+"\n");
  child.stdout.write('TIMEKEEPER {"battleSpeed":{"state":"verified","unused":"discard"}}\n');
  child.stdout.write('TIMEKEEPER {"state":"done","completed":5,"freeCompleted":2,"freeRemaining":0,"message":"完成"}\n');
  child.emit("close",0);
  service.tick();
  const list = (await request("/api/schedules")).result.schedules;
  assert.equal(list[0].lastRun.completed,5);
  assert.equal(list[0].lastRun.freeRemaining,0);
  assert.deepEqual(list[0].lastRun.storyProgress,story);
  assert.equal(list[0].lastRun.phases.storyProgress.state,"done");
  assert.equal((await request("/api/run",{...order,storyProgress:"yes"},token)).code,400);
  assert.equal((await request("/api/run",{...retest,storyProgress:true},token)).code,400);
  assert.deepEqual(list[0].lastRun.battleSpeed,{state:"verified"});
  assert.equal(list[0].nextRunAt,"2026-11-27T04:00:00.000Z");
  assert.deepEqual(JSON.parse(readFileSync(manualFile,"utf8")), stopped);

  assert.equal((await request("/api/run",{...order,closeEmulator:true},token)).code,202);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(args[args.indexOf("--node")+1],process.execPath);
  assert.equal(JSON.parse(args[args.indexOf("--preset")+1]).closeEmulator,true);
  assert.deepEqual(JSON.parse(child.stdin.read().toString()), credentials);
  child.stdout.write('TIMEKEEPER {"phase":"logout","phaseState":"done","message":"已登出"}\n');
  child.stdout.write('TIMEKEEPER {"state":"closing","phase":"closeEmulator","phaseState":"running","message":"正在关闭"}\n');
  assert.equal((await request("/api/status")).result.state,"closing");
  assert.equal((await request("/api/stop",{},token)).code,409);
  assert.equal((await request("/api/run",order,token)).code,409);
  assert.equal(child.stdin.read(),null);
  child.stdout.write('TIMEKEEPER {"phase":"closeEmulator","phaseState":"done","message":"已确认关闭"}\n');
  child.stdout.write("TIMEKEEPER " + JSON.stringify({
    state:"done", phase:"dailyTasks", phaseState:"skipped", message:"已核对 " + credentials.password,
    freeBefore:1, freeRemaining:0, completed:1, account:credentials.account,
    materialResults:[{...targets[0],password:credentials.password,state:"done",completed:1,firstAvailableAP:31,
      lastStageReading:{availableAP:31,costAP:25,token,account:credentials.account}}],
    limboReceipts:[{floor:1,half:2,team:2,password:credentials.password}],
    limboProgress:{reason:"victory",floor:1,half:2,stars:6,password:credentials.password},
  })+"\n");
  child.emit("close",0);
  const text = readFileSync(manualFile,"utf8");
  for (const secret of [token,...Object.values(credentials)]) assert.ok(!text.includes(secret));
  const completed = JSON.parse(text);
  assert.equal(completed.state,"done");
  assert.equal(completed.preset.closeEmulator,true);
  assert.equal(completed.phases.closeEmulator.state,"done");
  assert.equal(completed.materialResults[0].lastStageReading.costAP,25);
  assert.deepEqual(completed.limboProgress,{reason:"victory",floor:1,half:2,stars:6});
  assert.ok(completed.finishedAt);
  const lastChild = child;
  boot();
  const restored = (await request("/api/status")).result;
  assert.notEqual(restored.token,token);
  assert.equal(restored.capabilities.sdkConsent,true);
  assert.equal(restored.capabilities.limboRetest,true);
  assert.equal(restored.capabilities.closeEmulator,true);
  delete restored.token;
  delete restored.capabilities;
  assert.deepEqual(restored,completed);
  assert.equal(child,lastChild);
  for (const broken of ["{", JSON.stringify({...completed,state:"running"})]) {
    fs.writeFileSync(manualFile,broken);
    boot();
    assert.equal((await request("/api/status")).result.state,"idle");
    assert.equal(child,lastChild);
  }
});
