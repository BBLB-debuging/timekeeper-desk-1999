"use strict";

const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const fs = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {PassThrough} = require("node:stream");
const test = require("node:test");
const {runInNewContext} = require("node:vm");
const {AccountQueue,waitForEmulator} = require("../dist/mumu-queue.cjs");

const dist = join(__dirname,"../dist");
const origin = "http://127.0.0.1:4799";
const nextTurn = () => new Promise(r => setImmediate(r));

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(),"timekeeper-local-settings-"));
  const file = join(dir,"emulator-v1.json");
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const api = { startupOps:[], launches:0, enabled:false,
    launcher:async () => ({state:"online",message:"已连接"}), scheduledResults:[] };
  let handler;
  const bindings = {
    "./mumu-queue.cjs": {waitForEmulator:launch=>waitForEmulator(launch,api.wait,api.clock),AccountQueue:class extends AccountQueue {
      constructor(options) {
        const secrets = new Map();
        super({...options,vault:{seal(credentials) {
          const key = "cipher-" + secrets.size;
          secrets.set(key,credentials); return key;
        },open:key=>secrets.get(key)}});
        api.queue=this;
      }
    }},
    "./mumu-startup.cjs": {async manageStartup(mode, config) {
      api.startupOps.push({mode,address:config.address});
      if (api.startupError) throw new Error("无法读取 Windows 自启设置。");
      if (mode !== "Status") api.enabled = mode === "Install";
      return {enabled:api.enabled,message:"已读取"};
    }},
    "./mumu-emulator.cjs": {createEmulatorLauncher: config => async () => {
      assert.equal(config.address,"127.0.0.1:16384");
      api.launches++; return api.launcher();
    }},
    "./mumu-schedule.cjs": {Scheduler:class {
      constructor(options) {this.file = join(dir,"schedules-v1.json"); api.dispatch = options.launch; api.scheduleBusy = options.busy;}
      finish(status) { api.scheduledResults.push(status.state); }
      singleOrder(id) { if (id === "saved" && api.savedOrder) return api.savedOrder; throw new Error("missing"); }
      profileTemplate(id) { if (id === "saved" && api.template) return api.template; throw new Error("missing"); }
    }},
    "node:fs":{...fs,existsSync:() => true},
    "node:http":{createServer(fn) {handler = fn; return {on(){},listen(){}};}},
    "node:child_process":{spawn() {
      api.workers = (api.workers || 0) + 1;
      api.worker = Object.assign(new EventEmitter(), {
        stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()
      });
      return api.worker;
    }},
  };
  api.boot = () => runInNewContext(fs.readFileSync(join(dist,"mumu-runner.cjs"),"utf8"), {
    __dirname:dist, Buffer, process:{platform:"win32",argv:["node","runner","m9a","adb"],on(){}},console,
    require:name => bindings[name] ?? require(name.startsWith("./") ? join(dist,name) : name),
  });
  api.request = async (route, body, token, from = origin) => {
    const req = new PassThrough();
    const hasBody = body !== undefined;
    Object.assign(req,{url:"/api/"+route,method:hasBody?"POST":"GET",headers:{
      host:"127.0.0.1:4799",origin:from,"content-type":"application/json","x-timekeeper-token":token
    }});
    req.end(hasBody ? JSON.stringify(body) : undefined);
    let code,data;
    await handler(req,{writeHead(value){code=value;},end(raw){data=JSON.parse(raw);}});
    return {code,data};
  };
  api.file = file;
  api.boot();
  return api;
}

test("importing a local schedule copies its sealed login once even after renaming the profile",async t=>{
  const f=fixture(t), {token}=(await f.request("status")).data;
  const preset={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  f.template={sourcePlanId:"saved",label:"原计划",preset,cipher:"opaque-encrypted-login"};
  const route="profiles/from-plan", request=()=>f.request(route,{id:"saved"},token);
  assert.equal((await f.request(route,{id:"saved"},"wrong")).code,403);
  assert.equal((await f.request(route,{id:"saved"},token,"https://another.invalid")).code,403);
  assert.equal((await f.request(route,{id:"saved",cipher:"browser-override"},token)).code,400);
  let reads=0; f.queue.vault.open=()=>{reads++; throw new Error("never decrypt during import");};
  const result=await request();
  assert.equal(result.code,200);
  const first=result.data.profiles[0];
  assert.equal(first.sourcePlanId,"saved");
  assert.equal(first.preset.closeEmulator,true);
  assert.equal(f.queue.load().profiles[0].cipher,f.template.cipher);
  assert.doesNotMatch(JSON.stringify(result.data),/opaque-encrypted|cipher/);
  assert.equal((await f.request("profiles/save",{id:first.id,label:"新名称",preset,retainCredentials:true},token)).code,200);
  const [both,duplicate]=await Promise.all([request(),request()]);
  for (const repeat of [both,duplicate]) {
    assert.equal(repeat.data.profiles.length,1);
    assert.equal(repeat.data.profiles[0].id,first.id);
    assert.equal(repeat.data.profiles[0].label,"新名称");
  }
  assert.equal(reads,0);
});

test("run once from plan or profile opens only the selected local login and keeps it out of receipts",async t=>{
  const f=fixture(t), {token}=(await f.request("status")).data;
  const preset={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  const login={account:"sample-user",password:"private-password",sdkConsent:true};
  f.savedOrder={preset,credentials:login};
  for(const body of [{id:"saved",password:"override"},{id:"missing"}]) {
    assert.equal((await f.request("schedules/once",body,token)).code,400);
  }
  const first=await f.request("schedules/once",{id:"saved"},token);
  assert.equal(first.code,202);
  assert.equal((await f.request("schedules/once",{id:"saved"},token)).code,409);
  await nextTurn();
  assert.deepEqual(JSON.parse(f.worker.stdin.read().toString()),login);
  f.worker.stdout.write('TIMEKEEPER {"state":"done","completed":1}\n');
  f.worker.emit("close",0); await nextTurn();
  assert.deepEqual(f.scheduledResults,[]);
  const order=await f.request("profiles/save",{label:"一号",preset,...login},token);
  const ref={source:"profile",id:order.data.profiles[0].id};
  assert.equal((await f.request("run",{...preset,savedLogin:ref,password:"unauthorized"},token)).code,400);
  assert.equal((await f.request("run",{...preset,savedLogin:{source:"profile",id:"missing"}},token)).code,400);
  assert.equal((await f.request("run",{...preset,savedLogin:ref},token)).code,202);
  await nextTurn();
  assert.deepEqual(JSON.parse(f.worker.stdin.read().toString()),login);
  assert.doesNotMatch(JSON.stringify((await f.request("status")).data),/sample-user|private-password/);
});

test("worker conflict evidence crosses the runner boundary and only a confirmed local handback can dispatch again",async t=>{
  const f=fixture(t),{token}=(await f.request("status")).data;
  const preset={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  const profile=await f.request("profiles/save",{label:"测试",account:"example",password:"example",preset},token);
  const id=profile.data.profiles[0].id;
  await f.request("queue/run",{ids:[id]},token);
  await nextTurn();
  const wire=data=>f.worker.stdout.write("TIMEKEEPER "+JSON.stringify(data)+"\n");
  const closeWithConflict=async()=>{
    const now=Date.now();
    wire({phase:"login",phaseState:"unverified",message:"官服明确提示异地登录。"});
    wire({phase:"closeEmulator",phaseState:"done",message:"实例已停止。"});
    wire({state:"incomplete",completed:0,freeCompleted:0,analysisDay:new Date(now+14400000).toISOString().slice(0,10),
      sessionConflict:{kind:"other-device",beforeGameplay:true,occurredAt:new Date(now).toISOString()}});
    f.worker.emit("close",0);
    await f.queue.completion;
  };
  await closeWithConflict();
  const run=(await f.request("queue")).data.run;
  assert.equal(run.items[0].receipt.sessionConflict.kind,"other-device");
  assert.ok(run.items[0].retryConflictId);
  const body={runId:run.id,id,conflictId:run.items[0].retryConflictId};
  assert.equal((await f.request("queue/retry-conflict",body,token)).code,400);
  assert.equal((await f.request("queue/retry-conflict",{...body,ownerReleased:true},"bad")).code,403);
  assert.equal((await f.request("queue/retry-conflict",{...body,ownerReleased:true},token)).code,200);
  await nextTurn();
  await closeWithConflict();
  assert.equal((await f.request("queue")).data.run.items[0].retryConflictId,null);
});

test("startup and emulator settings enforce local token; true/false persist and status reads launch nothing", async t => {
  const f = fixture(t);
  const initial = (await f.request("status")).data;
  assert.equal(initial.capabilities.windowsStartup,true);
  const token = initial.token;
  assert.equal((await f.request("startup")).data.enabled,false);
  assert.deepEqual((await f.request("emulator/preferences")).data,{launchWhenDue:false});
  assert.equal(fs.existsSync(f.file),false);
  for (const [endpoint,body] of [["startup",{enabled:true}],["emulator/preferences",{launchWhenDue:true}],["emulator/start",{}]]) {
    for (const bad of [undefined,"wrong"]) assert.equal((await f.request(endpoint,body,bad)).code,403);
    assert.equal((await f.request(endpoint,body,token,"https://other.invalid")).code,403);
  }
  for (const invalid of [{},{enabled:"true"},{enabled:false,root:"D:\\other"},null,[]]) {
    assert.equal((await f.request("startup",invalid,token)).code,400);
  }
  for (const invalid of [{},{launchWhenDue:"false"},{launchWhenDue:true,address:"other"},null,[]]) {
    assert.equal((await f.request("emulator/preferences",invalid,token)).code,400);
  }
  assert.deepEqual(f.startupOps.map(row=>row.mode),["Status"]);
  assert.equal(fs.existsSync(f.file),false);
  for (const enabled of [true,false]) {
    const result = await f.request("startup",{enabled},token);
    assert.equal(result.code,200); assert.equal(result.data.enabled,enabled);
    assert.equal((await f.request("startup")).data.enabled,enabled);
  }
  assert.deepEqual(f.startupOps.map(row=>row.mode),["Status","Install","Status","Remove","Status"]);
  f.startupError=true;
  assert.equal((await f.request("startup")).code,503);
  assert.equal((await f.request("startup",{enabled:true},token)).code,503);
  assert.equal((await f.request("emulator/preferences",{launchWhenDue:true},token)).code,200);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file,"utf8")),{launchWhenDue:true});
  f.boot();
  assert.deepEqual((await f.request("emulator/preferences")).data,{launchWhenDue:true});
  assert.equal((await f.request("emulator/preferences",{launchWhenDue:false},token)).code,403);
  const newToken = (await f.request("status")).data.token;
  assert.equal((await f.request("emulator/preferences",{launchWhenDue:false},newToken)).data.launchWhenDue,false);
  fs.writeFileSync(f.file,"broken");
  assert.equal((await f.request("emulator/preferences")).code,503);
  assert.equal(f.launches,0);
});

test("local accounts API seals secrets, queues independent logins in order, and holds the device during wake",async t=>{
  const f = fixture(t),{token}=(await f.request("status")).data;
  assert.deepEqual((await f.request("queue")).data.profiles,[]);
  const preset={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  const input={label:"First",preset,account:"sample-A",password:"synthetic-secret",sdkConsent:true};
  for (const route of ["profiles/save","profiles/delete","queue/save","queue/run"]) {
    assert.equal((await f.request(route,input)).code,403);
    assert.equal((await f.request(route,input,token,"https://other.invalid")).code,403);
  }
  const first=(await f.request("profiles/save",input,token)).data.profiles[0];
  const second=(await f.request("profiles/save",{...input,label:"Second",account:"sample-B"},token)).data.profiles[1];
  assert.ok(first.preset.closeEmulator);
  assert.equal((await f.request("profiles/save",{...input,id:first.id,retainCredentials:true},token)).code,400);
  const ids=[second.id,first.id];
  const saved=await f.request("queue/save",{ids,time:"12:00",enabled:true},token);
  assert.equal(saved.code,200);assert.equal(saved.data.plan.enabled,true);
  let continueWake;
  f.launcher=()=>new Promise(resolve=>{continueWake=resolve;});
  assert.equal((await f.request("queue/run",{ids},token)).code,202);
  await nextTurn();
  assert.equal((await f.request("queue/run",{ids},token)).code,400);
  assert.equal((await f.request("run",preset,token)).code,409);
  assert.equal((await f.request("profiles/delete",{id:first.id},token)).code,400);
  for (const account of ["sample-B","sample-A"]) {
    continueWake({state:"online",message:"已连接"});
    await nextTurn();
    assert.equal(JSON.parse(f.worker.stdin.read().toString()).account,account);
    for (const phase of ["login","logout","closeEmulator"]) {
      f.worker.stdout.write("TIMEKEEPER "+JSON.stringify({phase,phaseState:"done",message:"已确认"})+"\n");
    }
    f.worker.stdout.write('TIMEKEEPER {"state":"done","completed":1,"message":"已完成"}\n');
    f.worker.emit("close",0);
    await nextTurn();
  }
  await f.queue.completion;
  const result=(await f.request("queue")).data;
  assert.equal(result.run.state,"done");
  assert.deepEqual(result.run.items.map(i=>[i.id,i.receipt.completed]),ids.map(id=>[id,1]));
  assert.doesNotMatch(JSON.stringify(result),/sample-A|sample-B|synthetic-secret|cipher-|sdkConsent/);
  assert.equal(f.launches,2);
});

test("starting MuMu accepts only the configured instance and coalesces concurrent button clicks", async t => {
  const f=fixture(t);
  const {token}=(await f.request("status")).data;
  for (const invalid of [null,[],{address:"127.0.0.1:9999"},{index:2}]) {
    assert.equal((await f.request("emulator/start",invalid,token)).code,400);
  }
  assert.equal(f.launches,0);
  let finish;
  f.launcher = () => new Promise(r => {finish=r;});
  const a=f.request("emulator/start",{},token), b=f.request("emulator/start",{},token);
  await nextTurn();
  assert.equal(f.launches,1);
  finish({state:"starting",instance:0,message:"启动中"});
  assert.equal((await a).code,200); assert.deepEqual((await b).data,{state:"starting",instance:0,message:"启动中"});
  f.launcher=async()=>({state:"manual",message:"需手动开启"});
  assert.equal((await f.request("emulator/start",{},token)).code,409);
  f.launcher=async()=>{throw new Error("启动失败");};
  assert.equal((await f.request("emulator/start",{},token)).code,503);
  assert.ok(!f.worker);
});

test("an accepted immediate order holds the device and waits for the configured instance before dispatch",async t=>{
  const f=fixture(t), initial=(await f.request("status")).data, token=initial.token;
  assert.equal(initial.capabilities.manualWake,true);
  const preset={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  for (const [body,key,code] of [[preset,"invalid",403],[{...preset,candy:true},token,400],
      [{...preset,account:"missing-password"},token,400],[{...preset,limboResume:{}},token,400]]) {
    assert.equal((await f.request("run",body,key)).code,code);
  }
  await f.request("status");
  assert.equal((await f.request("check",{},token)).code,202);
  f.worker.stdout.write('TIMEKEEPER {"state":"offline"}\n');
  f.worker.emit("close",0);
  assert.equal(f.launches,0);
  let nextPoll;
  f.wait=()=>new Promise(resolve=>{nextPoll=resolve;});
  f.launcher=async()=>f.launches===1 ? {state:"starting",message:"MuMu 启动中"} : {state:"online",message:"实例已连接"};
  const result=await f.request("run",{...preset,account:"sample-A",password:"secret-for-test"},token);
  assert.equal(result.code,202);
  assert.equal(result.data.phases.startEmulator.state,"running");
  await nextTurn();
  assert.equal(f.workers,1); // Only the earlier read-only connection check.
  assert.equal((await f.request("status")).data.message,"MuMu 启动中");
  assert.equal(f.scheduleBusy(),true);
  assert.equal(f.queue.busy(),true);
  for (const [route,data] of [["check",{}],["run",preset],["limbo/resume",{id:"old"}]]) {
    assert.equal((await f.request(route,data,token)).code,409);
  }
  nextPoll();
  await nextTurn();
  const ready=(await f.request("status")).data;
  assert.equal(ready.phases.startEmulator.state,"done");
  assert.equal(ready.phases.startEmulator.message,"实例已连接");
  assert.deepEqual(JSON.parse(f.worker.stdin.read().toString()),{account:"sample-A",password:"secret-for-test"});
  assert.equal(f.workers,2);
  f.worker.stdout.write('TIMEKEEPER {"state":"done","message":"已完成"}\n');
  f.worker.emit("close",0);
  f.boot();
  const finished=(await f.request("status")).data;
  assert.equal(finished.state,"done");
  assert.equal(finished.phases.startEmulator.state,"done");
  assert.doesNotMatch(JSON.stringify(finished),/sample-A|secret-for-test/);
});

test("cancelled manual wake never dispatches a late worker; a new order can use the same instance",async t=>{
  const f=fixture(t), {token}=(await f.request("status")).data;
  const preset={mode:"limbo",candy:false,limbo:{enabled:true,manualFrom:5,testFloor:1}};
  let finish;
  f.launcher=()=>new Promise(resolve=>{finish=resolve;});
  assert.equal((await f.request("run",preset,token)).code,202);
  await nextTurn();
  const stopped=await f.request("stop",{},token);
  assert.equal(stopped.code,202);
  assert.equal(stopped.data.state,"stopped");
  assert.equal(stopped.data.phases.startEmulator.state,"unverified");
  assert.equal((await f.request("stop",{},token)).code,409);
  assert.equal(f.scheduleBusy(),false);
  assert.equal(f.queue.busy(),false);
  const next={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  assert.equal((await f.request("run",next,token)).code,202);
  finish({state:"online",message:"已就绪"});
  await nextTurn();
  assert.equal(f.launches,1);
  assert.equal(f.workers,1);
  const live=(await f.request("status")).data;
  assert.equal(live.preset.mode,"daily");
  assert.equal(live.phases.startEmulator.state,"done");
});

test("ambiguous instances and boot timeouts leave a persistent blocked receipt and no worker",async t=>{
  const f=fixture(t), preset={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  for (const state of ["manual","starting"]) {
    let now=0;
    f.clock=()=>now; f.wait=async ms=>{now+=ms;};
    f.launcher=async()=>({state,message:"无法核对指定实例"});
    const {token}=(await f.request("status")).data;
    assert.equal((await f.request("run",preset,token)).code,202);
    await nextTurn();
    f.boot();
    const restored=(await f.request("status")).data;
    assert.equal(restored.state,"blocked");
    assert.equal(restored.phases.startEmulator.state,"failed");
    assert.match(restored.message,state==="manual" ? /无法核对指定实例/ : /超时/);
    assert.equal(f.workers,undefined);
  }
});

test("scheduled runs request MuMu only with opt-in and explicit preflight-offline receipt",async t=>{
  const f=fixture(t), {token}=(await f.request("status")).data;
  const preset={mode:"daily",count:1,candy:false,target:{kind:"mainline",stage:"13-20E"}};
  async function blocked(receipt) {
    f.dispatch(preset,{account:"",password:""});
    f.worker.stdout.write("TIMEKEEPER "+JSON.stringify({state:"blocked",...receipt})+"\n");
    f.worker.emit("close",0); await nextTurn();
  }
  await blocked({retryBeforeStart:true,emulatorOffline:true});
  assert.equal(f.launches,0);
  await f.request("emulator/preferences",{launchWhenDue:true},token);
  await blocked({retryBeforeStart:true}); // Player in an active battle.
  await blocked({emulatorOffline:true}); // No proof that the worker has not started.
  assert.equal(f.launches,0);
  await blocked({retryBeforeStart:true,emulatorOffline:true});
  assert.equal(f.launches,1);
  assert.equal((await f.request("status")).data.phases.startEmulator.state,"done");
  f.worker.stdout.write('TIMEKEEPER {"state":"done","message":"完成"}\n');
  f.worker.emit("close",0); await nextTurn();
  await f.request("emulator/preferences",{launchWhenDue:false},token);
  await blocked({retryBeforeStart:true,emulatorOffline:true});
  assert.equal(f.launches,1);
  assert.deepEqual(f.scheduledResults,["blocked","blocked","blocked","done","blocked"]);
});
