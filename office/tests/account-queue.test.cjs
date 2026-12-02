"use strict";
const fs = require("node:fs");
const {join} = require("node:path");
const {tmpdir} = require("node:os");
const test = require("node:test");
const assert = require("node:assert/strict");
const {AccountQueue,waitForEmulator} = require("../dist/mumu-queue.cjs");
const {randomUUID} = require("node:crypto");

const ready = {state:"online",message:"在线"};
const success = {state:"done",phases:{login:{state:"done"},logout:{state:"done"},closeEmulator:{state:"done"}},completed:1};
function conflict(now, beforeGameplay=true) {
  return {state:"incomplete",analysisDay:"2026-11-26",completed:beforeGameplay ? 0 : 1,freeCompleted:0,
    sessionConflict:{kind:"other-device",beforeGameplay,occurredAt:new Date(now).toISOString()},
    phases:{login:{state:beforeGameplay ? "unverified" : "done"},closeEmulator:{state:"done"}}};
}
function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(),"timekeeper-test-profiles-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,"accounts-queue-v1.json");
  const ciphers = new Map(), events = [], api = {};
  const config = {file,busy:()=>false,clock:()=>api.now,validatePreset:v=>v?.mode==="daily" ? {...v,closeEmulator:true}:null,
    vault:{seal(credentials) {const key=randomUUID(); ciphers.set(key,credentials);return key;},
      open(key){assert.ok(ciphers.has(key));return ciphers.get(key);}},
    wake:async()=>{events.push("wake");return ready;},
    execute:async(preset,credentials,online)=>{
      assert.equal(online,ready);assert.ok(preset.closeEmulator);events.push([credentials.account,preset.count]);
      return api.perform ? api.perform(credentials.account) : success;
    }};
  api.now = Date.parse("2026-11-26T11:59:00+08:00");
  api.queue = new AccountQueue(config);
  api.add=(label,account,count=1)=>{
    api.queue.saveProfile({label,credentials:{account,password:"test-password"},preset:{mode:"daily",count}});
    return api.queue.snapshot().profiles.at(-1).id;
  };
  return Object.assign(api,{file,config,events});
}

test("two profiles use separate vault entries and shutdown receipts before switching",async t=>{
  const f=setup(t),a=f.add("甲","synthetic-A",2),b=f.add("乙","synthetic-B",3),q=f.queue;
  assert.doesNotMatch(fs.readFileSync(f.file,"utf8"),/synthetic|test-password/);
  q.saveProfile({id:a,label:"甲",preset:{mode:"daily",count:4},retainCredentials:true});
  assert.throws(()=>q.begin([b,b]));
  q.begin([b,a]);
  assert.throws(()=>q.begin([b]));
  assert.throws(()=>q.remove(a));
  await q.completion;
  assert.deepEqual(f.events,["wake",["synthetic-B",3],"wake",["synthetic-A",4]]);
  const snap=q.snapshot();
  assert.equal(snap.run.state,"done");assert.deepEqual(snap.run.items.map(x=>x.receipt.completed),[1,1]);
  assert.equal(snap.run.source,"manual");
  assert.doesNotMatch(JSON.stringify(snap),/cipher|synthetic|test-password/);
  assert.deepEqual(new AccountQueue(f.config).snapshot(),snap);
});

test("incomplete shutdown holds remaining accounts and preserves settlements",async t=>{
  const f=setup(t),a=f.add("甲","A"),b=f.add("乙","B");
  f.perform=()=>({...success,phases:{...success.phases,closeEmulator:{state:"unverified"}}});
  f.queue.begin([a,b]);await f.queue.completion;
  const {run}=f.queue.snapshot();
  assert.equal(run.state,"incomplete");assert.equal(run.items[0].receipt.completed,1);
  assert.equal(run.items[0].state,"incomplete");assert.equal(run.items[1].state,"pending");
  assert.deepEqual(f.events,["wake",["A",1]]);
});

test("a safely isolated conflict advances the queue; two distinct incidents within ten minutes retire that account",async t=>{
  const f=setup(t),a=f.add("甲","A"),b=f.add("乙","B"),q=f.queue;
  f.perform=id=>id==="A" ? conflict(f.now) : success;
  q.begin([a,b]); await q.completion;
  const run=q.snapshot().run, request={id:a,runId:run.id,ownerReleased:true,conflictId:run.items[0].retryConflictId};
  assert.equal(run.state,"incomplete"); assert.ok(request.conflictId);
  assert.equal(run.items[1].state,"done");
  assert.throws(()=>q.retryConflict({...request,ownerReleased:false}));
  assert.throws(()=>q.retryConflict({...request,conflictId:"stale"}));
  f.now+=600000;
  q.retryConflict(request); await q.completion;
  const item=q.snapshot().run.items[0];
  assert.equal(q.snapshot().run.id,run.id);
  assert.equal(item.retryConflictId,null); assert.equal(item.conflictAttempts.length,1);
  assert.match(item.conflictMessage,/十分钟内已两次/);
  assert.deepEqual(f.events,["wake",["A",1],"wake",["B",1],"wake",["A",1]]);
  assert.throws(()=>q.retryConflict(request));
});

test("only an untouched original login can be retried and settlements survive an interruption",async t=>{
  const f=setup(t),a=f.add("甲","A"),b=f.add("乙","B"),q=f.queue;
  f.perform=id=>conflict(f.now,id==="A");
  q.begin([a,b]); await q.completion;
  const run=q.snapshot().run, request={id:a,runId:run.id,ownerReleased:true,conflictId:run.items[0].retryConflictId};
  assert.ok(request.conflictId); assert.equal(run.items[1].retryConflictId,null);
  assert.equal(run.items[1].receipt.completed,1);
  f.now+=600001;
  q.retryConflict(request); await q.completion;
  const second=q.snapshot().run.items[0];
  assert.ok(second.retryConflictId); assert.notEqual(second.retryConflictId,request.conflictId);
  q.saveProfile({id:a,label:"甲",preset:{mode:"daily",count:2},retainCredentials:true});
  assert.throws(()=>q.retryConflict({...request,conflictId:second.retryConflictId}));
});

test("the next one-off batch preserves the previous per-account settlement and the schedule",async t=>{
  const f=setup(t),a=f.add("甲","sample-A"),b=f.add("乙","sample-B");
  f.queue.savePlan({ids:[b,a],time:"12:00",enabled:true});
  const plan=f.queue.snapshot().plan;
  f.queue.begin([a]);await f.queue.completion;
  const previous=f.queue.snapshot().run;
  f.queue.begin([b]);await f.queue.completion;
  const snapshot=new AccountQueue(f.config).snapshot();
  assert.deepEqual(snapshot.plan,plan);
  assert.deepEqual(snapshot.history,[previous]);
  assert.equal(snapshot.history[0].items[0].receipt.completed,1);
  assert.doesNotMatch(JSON.stringify(snapshot.history),/sample-A|test-password|cipher/);
});

test("approved service joins the daily window, retains login on edit and stops at Beijing midnight",async t=>{
  const f=setup(t),q=f.queue,b=f.add("原档案","B"),a=f.add("服务账号","A");
  const preset={mode:"daily",count:5,storyProgress:true};
  const term={requestId:"sample-1",fromDay:"2026-11-27",untilDay:"2026-11-28"};
  q.savePlan({ids:[b],enabled:false,time:"12:00"});
  q.approveService({id:a,label:"服务账号",preset,serviceTerm:term});
  q.saveProfile({id:a,label:"服务单",preset,retainCredentials:true});
  let view=q.snapshot();
  assert.deepEqual(view.plan.ids,[b]); assert.equal(view.plan.enabled,false);
  assert.deepEqual(view.profiles[1].serviceTerm,term); assert.equal(view.profiles[1].serviceStatus,"upcoming");
  assert.equal(view.plan.serviceNextAt,"2026-11-27T04:00:00.000Z");
  assert.throws(()=>q.savedLogin(a),/服务期/);
  q.begin([a,b]); await q.completion; assert.deepEqual(q.snapshot().run.items.map(p=>p.state),["skipped","done"]);
  assert.deepEqual(f.events,["wake",["B",1]]);
  f.now=Date.parse("2026-11-27T12:01+08:00"); const recovered=new AccountQueue(f.config);
  recovered.tick(); await recovered.completion; recovered.tick();
  assert.deepEqual(f.events.slice(2),["wake",["A",5]]); assert.equal(recovered.snapshot().plan.serviceNextAt,"2026-11-28T04:00:00.000Z");
  f.now=Date.parse("2026-11-28T23:59:59+08:00");
  assert.equal(recovered.savedLogin(a).label,"服务单");
  recovered.tick();await recovered.completion;
  f.now+=1000; assert.throws(()=>recovered.savedLogin(a),/结束/); assert.equal(recovered.snapshot().profiles[1].serviceStatus,"expired");
  recovered.tick(); assert.equal(f.events.length,6); assert.ok(!recovered.snapshot().plan.serviceNextAt);
});

test("service rejects enabled source plans and avoids repeating an earlier source-plan run",async t=>{
  const f=setup(t),q=f.queue;
  let source={enabled:true,lastRun:{day:"2026-11-26"}};
  q.sourcePlan=()=>source;
  q.importPlan({sourcePlanId:"original",label:"测试",preset:{mode:"daily",count:1},cipher:"opaque"});
  const p=q.snapshot().profiles[0],term={requestId:"sample",fromDay:"2026-11-26",untilDay:"2026-11-28"};
  const approve=()=>q.approveService({id:p.id,label:p.label,preset:p.preset,serviceTerm:term});
  assert.throws(approve,/暂停/); assert.equal(q.snapshot().profiles[0].serviceTerm,undefined);
  source.enabled=false; approve(); assert.throws(()=>q.assertSourcePlanCanEnable("original"),/服务结束/);
  q.assertSourcePlanCanEnable("other"); f.now+=60000; q.tick();await q.completion;
  assert.deepEqual(f.events,[]); assert.equal(q.snapshot().run.items[0].state,"skipped");
  assert.match(q.snapshot().run.items[0].receipt.message,/来源计划/);
  f.now=Date.parse("2026-11-29T00:00+08:00"); q.assertSourcePlanCanEnable("original");
});

test("scheduled batch claims its game day and restart cannot dispatch it twice",async t=>{
  const f=setup(t),a=f.add("甲","A"),b=f.add("乙","B");
  f.queue.savePlan({ids:[b,a],time:"12:00",enabled:true});
  assert.equal(f.queue.snapshot().plan.nextRunAt,"2026-11-26T04:00:00.000Z");
  f.queue.tick();assert.equal(f.queue.snapshot().run,null);
  f.now += 60000;
  f.queue.tick();await f.queue.completion;f.queue.tick();
  assert.equal(f.queue.snapshot().run.source,"scheduled");
  const rebooted = new AccountQueue(f.config);
  rebooted.tick();assert.equal(f.events.length,4);
  f.now += 86400000;rebooted.tick();await rebooted.completion;assert.equal(f.events.length,8);
  const disk = JSON.parse(fs.readFileSync(f.file,"utf8"));
  disk.run.state="running";disk.run.items[0].state="running";
  fs.writeFileSync(f.file,JSON.stringify(disk));
  const crashed=new AccountQueue(f.config); crashed.tick();
  assert.equal(crashed.snapshot().run.state,"interrupted");assert.equal(f.events.length,8);
});

test("queue recovery keeps confirmed half-stage wins with the interrupted account",async t=>{
  const f=setup(t),a=f.add("甲","A"),b=f.add("乙","B");
  const win={floor:1,half:2,team:2};
  let recovered;
  f.perform=()=>{
    f.queue.checkpoint({limboCompleted:1,limboReceipts:[win],limboProgress:{reason:"victory",floor:1,half:2}});
    recovered=new AccountQueue(f.config).snapshot().run;
    return {state:"incomplete"};
  };
  f.queue.begin([a,b]);await f.queue.completion;
  assert.equal(recovered.items[0].state,"interrupted");
  assert.deepEqual(recovered.items[0].receipt.limboReceipts,[win]);
  assert.equal(recovered.items[1].state,"pending");assert.deepEqual(f.events,["wake",["A",1]]);
});

test("cold startup waits for online; manual or timeout never permits login",async()=>{
  let n=0,now=100;
  const states=["starting","starting","online"];
  const wake=()=>Promise.resolve({state:states[n++]});
  assert.equal((await waitForEmulator(wake,async ms=>{now+=ms;},()=>now)).state,"online");
  assert.equal(n,3);
  await assert.rejects(waitForEmulator(async()=>({state:"manual",message:"实例状态不明确"})),/实例状态/);
  await assert.rejects(waitForEmulator(async()=>({state:"starting"}),async()=>{now+=160000;},()=>now),/超时/);
});
