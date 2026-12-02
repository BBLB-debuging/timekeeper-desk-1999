"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const {join}=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const {Intake,asDaily,serviceTerm}=require("../dist/mumu-intake.cjs");
const {AccountQueue}=require("../dist/mumu-queue.cjs");

const request={targetIds:["110904:13-20E","110804:14-20E"],budget:"count",count:2,limboFrom:null};
const reader="a".repeat(64);
const hash=value=>createHash("sha256").update(value).digest("hex");
const reference=id=>"TZ-"+id.toString(16).toUpperCase().padStart(12,"0");
const success={state:"done",completed:1,phases:{login:{state:"done"},logout:{state:"done"},closeEmulator:{state:"done"}}};

function fixture(t) {
  const dir=fs.mkdtempSync(join(os.tmpdir(),"tk-inbox-"));
  t.after(()=>{for (const name of fs.readdirSync(dir)) fs.unlinkSync(join(dir,name));fs.rmdirSync(dir);});
  const records=new Map();
  const vault={
    seal(value) { const key=randomUUID();records.set(key,structuredClone(value));return key; },
    open(key) { assert.ok(records.has(key));return structuredClone(records.get(key)); },
  };
  const f={now:Date.parse("2026-11-26T11:58:00+08:00"),inbox:[],afters:[],runs:[],receipt:{state:"pending"}};
  const clock=()=>f.now;
  const queue=new AccountQueue({file:join(dir,"profiles.json"),vault,clock,validatePreset:p=>structuredClone(p),busy:()=>false,
    wake:async()=>({state:"online"}),execute:async(p,login)=>{f.runs.push([login.account,p.count,p.storyProgress]);return success;}});
  queue.saveProfile({label:"样例",preset:asDaily({...request,count:4}),credentials:{account:"sample-account",password:"sample-password"}});
  async function call(route,body,admin) {
    if (route==="admin/lookup") {
      assert.equal(admin,reader);
      if (f.lookup) await f.lookup();
      return {item:structuredClone(f.inbox.find(item=>item.reference===body.reference) || null)};
    }
    if (route==="admin/inbox") {
      assert.equal(admin,reader);f.afters.push(body.after);
      const rows=f.inbox.filter(item=>item.id>body.after);
      const items=rows.slice(0,50);
      return {items:structuredClone(items),nextAfter:items.at(-1)?.id || body.after,hasMore:rows.length>items.length};
    }
    if (route==="invites") {
      assert.equal(admin,reader);f.job={...body};return {state:"pending",expiresAt:clock()+3600000};
    }
    assert.equal(route,"pull");assert.equal(admin,undefined);
    assert.equal(hash(body.readKey),f.job.readHash);
    if (f.pulling) await f.pulling();
    return structuredClone(f.receipt);
  }
  f.post=id=>f.inbox.push({id,reference:reference(id),submittedAt:clock(),preset:structuredClone(request)});
  const file=join(dir,"intake.json");
  return Object.assign(f,{file,queue,p:queue.snapshot().profiles[0],make:()=>new Intake({file,queue,call,vault,reader,clock})});
}
function apply(intake,id,profileId,preset=request,period="30d") {
  const card=intake.snapshot().cards.find(c=>c.id===id);
  intake.apply({id,profileId,revision:card.revision,preset,period});
}

test("reference import, concurrent sync and a repeated import retain exactly one operator decision",async t=>{
  const f=fixture(t),intake=f.make(),id=reference(4);
  f.post(1);f.post(4);f.inbox[1].accountAlias=f.p.label;
  let release,began;
  const waiting=new Promise(r=>{began=r;});
  f.lookup=()=>{began();return new Promise(r=>{release=r;});};
  const pending=intake.importReference("  "+id.toLowerCase()+" ");
  await waiting;await intake.refresh();
  const card=intake.snapshot().cards.find(row=>row.id===id);
  assert.equal(card.accountAlias,f.p.label);assert.equal(card.profileId,null);assert.equal(card.state,"received");
  assert.equal(f.queue.snapshot().profiles[0].serviceTerm,undefined);
  apply(intake,id,f.p.id,{...request,count:7},"6m");
  const approved=intake.snapshot().cards.find(row=>row.id===id);
  release();await pending;
  const reopened=f.make();
  await reopened.importReference(id);
  assert.deepEqual(reopened.snapshot().cards.filter(c=>c.id===id),[approved]);
  assert.equal(f.queue.snapshot().profiles[0].preset.count,7);
});

test("manual import preserves the auto-sync cursor and never revives a rejected order",async t=>{
  const f=fixture(t),intake=f.make(); f.post(2);f.post(5);
  for(const invalid of ["","123",null]) await assert.rejects(intake.importReference(invalid),/编号/);
  await assert.rejects(intake.importReference(reference(99)),/未找到/);
  await intake.importReference(reference(5));
  assert.equal(JSON.parse(fs.readFileSync(f.file)).cursor,0);
  const card=intake.snapshot().cards[0];intake.cancel(card.id,card.revision);
  const reopened=f.make();await reopened.refresh();await reopened.importReference(card.id);
  const cards=reopened.snapshot().cards;
  assert.equal(cards.length,2);assert.equal(cards.find(c=>c.id===card.id).state,"rejected");
  assert.equal(cards.find(c=>c.id===reference(2)).state,"received");
  assert.equal(f.queue.snapshot().profiles[0].serviceTerm,undefined);
});

test("a paired invite receives after restart and waits for approval; only approved edited tasks run",async t=>{
  const f=fixture(t),initial=f.make(),cipher=f.queue.load().profiles[0].cipher;
  const link=await initial.invite({profileId:f.p.id});
  const write=link.url.split("#invite=")[1];assert.equal(hash(write),f.job.writeHash);
  assert.ok(!fs.readFileSync(f.file,"utf8").includes(write));
  f.receipt={state:"submitted",preset:request};
  const intake=f.make();await intake.refresh();await intake.refresh();
  const card=intake.snapshot().cards[0];assert.equal(card.state,"received");assert.equal(card.profileId,f.p.id);
  f.queue.tick();assert.equal(f.queue.snapshot().run,null);assert.equal(f.queue.snapshot().profiles[0].preset.count,4);
  const edited={...request,count:3,storyProgress:true,limboFrom:5};
  apply(intake,card.id,f.p.id,edited);
  const approved=intake.snapshot().cards[0],term=approved.serviceTerm;
  assert.equal(approved.state,"approved");assert.deepEqual(approved.preset,edited);
  assert.equal(f.queue.load().profiles[0].cipher,cipher);
  assert.deepEqual(term,{requestId:card.id,fromDay:"2026-11-26",untilDay:"2026-12-25"});
  const snapshot=f.queue.snapshot();assert.equal(snapshot.plan.enabled,false);assert.deepEqual(snapshot.plan.ids,[]);
  assert.equal(snapshot.plan.serviceNextAt,"2026-11-26T04:00:00.000Z");
  assert.equal(snapshot.run,null);
  assert.doesNotMatch(JSON.stringify(intake.snapshot()),new RegExp(reader+"|sample-password|"+cipher));
  f.now=Date.parse("2026-11-26T12:01:00+08:00");f.queue.tick();await f.queue.completion;
  f.queue.tick();assert.deepEqual(f.runs,[["sample-account",3,true]]);
  f.now+=86400000;apply(intake,card.id,f.p.id,{...request,count:6},"keep");
  assert.deepEqual(f.make().snapshot().cards[0].serviceTerm,term);
  assert.equal(f.queue.snapshot().profiles[0].preset.count,6);
  assert.deepEqual(f.queue.snapshot().profiles[0].serviceTerm,term);
});

test("public inbox paginates, saves the cursor over restart, and rejected requests never enter the queue",async t=>{
  const f=fixture(t);for(let i=1;i<=53;i++) f.post(i);
  const first=f.make();await first.refresh();
  assert.deepEqual(f.afters,[0,50]);const rows=first.snapshot().cards;
  assert.equal(rows.length,53);assert.ok(rows.every(c=>c.state==="received" && c.profileId===null));
  f.post(54);const next=f.make();await next.refresh();await next.refresh();
  assert.deepEqual(f.afters,[0,50,53,54]);assert.equal(next.snapshot().cards.length,54);
  const card=rows[0];next.cancel(card.id,card.revision);
  assert.throws(()=>apply(next,card.id,f.p.id),/待审批/);
  f.now+=120000;f.queue.tick();assert.deepEqual(f.runs,[]);assert.equal(f.queue.snapshot().run,null);
  assert.equal(f.queue.snapshot().profiles[0].serviceTerm,undefined);
  assert.equal(f.make().snapshot().cards[0].state,"rejected");
  assert.equal(JSON.parse(fs.readFileSync(f.file,"utf8")).cursor,54);
});

test("decision revisions prevent stale edits and limit a live service to one approved account",async t=>{
  const f=fixture(t);f.post(1);f.post(2);
  const intake=f.make();await intake.refresh();
  const [first,second]=intake.snapshot().cards;
  const decision={id:first.id,profileId:f.p.id,revision:first.revision,preset:request,period:1};
  f.queue.active=true;assert.throws(()=>intake.apply(decision),/执行中/);f.queue.active=false;
  assert.equal(intake.snapshot().cards[0].state,"received");assert.equal(f.queue.snapshot().profiles[0].serviceTerm,undefined);
  assert.throws(()=>intake.apply(decision),/刷新/);
  apply(intake,first.id,f.p.id,request,1);
  assert.throws(()=>intake.apply(decision),/刷新/);assert.throws(()=>intake.cancel(first.id,first.revision));
  assert.throws(()=>apply(intake,second.id,f.p.id),/已有有效委托/);
  const active=intake.snapshot().cards[0];
  f.queue.saveProfile({label:"另一个样例",preset:asDaily(request),credentials:{account:"second",password:"demo"}});
  const other=f.queue.snapshot().profiles[1];
  assert.throws(()=>intake.apply({...decision,revision:active.revision,profileId:other.id}),/有效的本机账号/);
  assert.equal(f.queue.snapshot().profiles[1].serviceTerm,undefined);
  f.now+=86400000;apply(intake,second.id,f.p.id,request,"30d");
  assert.equal(f.queue.snapshot().profiles[0].serviceTerm.requestId,second.id);
});

test("cancelling a pending invite discards late remote answers; expired links leave credentials unchanged",async t=>{
  const f=fixture(t),intake=f.make();
  const first=await intake.invite({label:"委托"});
  f.receipt={state:"submitted",preset:request};
  let began,release;const started=new Promise(resolve=>{began=resolve;});
  f.pulling=()=>{began();return new Promise(resolve=>{release=resolve;});};
  const reading=intake.refresh();await started;
  intake.cancel(first.id,1);release();await reading;
  assert.equal(intake.snapshot().cards[0].state,"cancelled");assert.equal(f.queue.snapshot().profiles[0].preset.count,4);
  await intake.invite({profileId:f.p.id});f.now+=3600000;
  await intake.refresh();assert.equal(intake.snapshot().cards[1].state,"expired");assert.equal(f.queue.snapshot().run,null);
});

test("approved queue changes are reconciled when the process exits before persisting the approval receipt",async t=>{
  const f=fixture(t),intake=f.make();f.post(1);await intake.refresh();
  const update=intake.update.bind(intake);
  intake.update=(id,patch)=>{if (patch.state==="approved") throw new Error("test interruption");update(id,patch);};
  assert.throws(()=>apply(intake,reference(1),f.p.id),/test interruption/);
  assert.equal(f.queue.snapshot().profiles[0].serviceTerm.requestId,reference(1));
  const reload=f.make();await reload.refresh();
  assert.equal(reload.snapshot().cards[0].state,"approved");assert.equal(f.queue.snapshot().run,null);
});

test("inclusive service periods follow Beijing calendar dates, leap years and six-month month ends",()=>{
  const dates=(start,period)=>serviceTerm("sample",period,Date.parse(start));
  assert.deepEqual(dates("2026-01-31T16:00:00Z","30d"),{requestId:"sample",fromDay:"2026-02-01",untilDay:"2026-03-02"});
  assert.equal(dates("2026-08-31T00:00+08:00","6m").untilDay,"2027-02-28");
  assert.equal(dates("2027-08-31T00:00+08:00","6m").untilDay,"2028-02-29");
  assert.equal(dates("2026-01-31T00:00+08:00","6m").untilDay,"2026-07-30");
  assert.equal(dates("2026-11-27T00:00+08:00",1).untilDay,"2026-11-27");
  for(const period of [0,367,"keep","7"]) assert.throws(()=>dates("2026-11-27T00:00+08:00",period));
});
test("only bounded daily tasks with recognized material IDs and an optional story step can be imported",()=>{
  assert.equal(asDaily({...request,storyProgress:true}).storyProgress,true);
  for(const value of [{...request,password:"example"},{...request,limboFrom:0},{...request,budget:"all"},
      {...request,targetIds:["other"]},{...request,storyProgress:"true"},{...request,targetIds:[request.targetIds[0],request.targetIds[0]]}])
    assert.throws(()=>asDaily(value));
});
