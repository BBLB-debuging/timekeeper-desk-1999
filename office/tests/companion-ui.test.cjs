"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const dist = path.join(__dirname, "../dist");
const source = fs.readFileSync(path.join(dist, "mumu.html"), "utf8");
const scripts = [...source.matchAll(/<script src="\.\/([^"]+)"/g)].map(match => match[1]);
const waits = () => new Promise(resolve => setImmediate(resolve));

class El {
  constructor(tag) { this.tag = tag; this.children = []; this.events = {}; this.dataset = {}; this.value = ""; }
  replaceChildren(...items) { this.children = items; if (this.tag === "select") this.value = items[0]?.value || ""; }
  replaceChild(next,old) { this.children.splice(this.children.indexOf(old),1,next); }
  append(...items) { this.children.push(...items); }
  addEventListener(type, fn) { this.events[type] = fn; }
  focus() {}
  querySelector(selector) {
    const attr = selector === "[data-material]" ? "material" : "materialStage";
    for (const label of this.children) {
      const target = label.children.find(child => Object.hasOwn(child.dataset, attr));
      if (target) return target;
    }
  }
  find(text) {
    if (this.textContent === text) return this;
    return this.children.map(el => el.find(text)).find(Boolean);
  }
}

async function open(hash = "", local = true, supportsConsent = true, deviceState = {state:"ready",message:"已连接"}, queueHandler) {
  const elements = new Map([...source.matchAll(/ id="([^"]+)"/g)].map(match => [match[1],new El("section")]));
  const requests = [], plans = [];
  let polling, destination;
  const events = {};
  const origin = local ? "http://127.0.0.1:4799" : "https://example.test";
  const window = {addEventListener:(type, fn) => events[type] = fn, confirm:() => true};
  class Option extends El { constructor(text,value) { super("option"); this.textContent=text; this.value=value; } }
  const ctx = vm.createContext({ URLSearchParams,Intl, AbortSignal,crypto,window, Option,
    location:{origin,hash,protocol:new URL(origin).protocol,pathname:"/",search:"",replace:to=>{destination=to;}},
    history:{replaceState:()=>{ctx.location.hash="";}},
    document:{ head:new El("head"),createElement:tag=>new El(tag),getElementById:id=>elements.get(id) },
    setInterval:fn=>{polling=fn;},
    fetch: async (url,options={}) => {
      const body = options.body && JSON.parse(options.body);
      requests.push({url,method:options.method || "GET",body});
      let result = {...deviceState,token:"session-token"};
    if (supportsConsent) result.capabilities = {sdkConsent:true, editSchedules:true, windowsStartup:true, manualWake:true, closeEmulator:true,limboRetest:true,storyProgress:true,chapterOne:true,exploration:true,lucidscape:true,silence:true,accountQueue:Boolean(queueHandler),singleOrder:true};
      if (queueHandler && (url.startsWith("/api/queue") || url.startsWith("/api/profiles/"))) {
        result = queueHandler(url,body,options);
      }
      if (url.includes("/schedules")) {
        const row = plans.find(item=>item.id === body?.id);
        if (url.endsWith("/save")) {
          const next = {id:body.id,label:body.label,time:body.time,enabled:body.editExisting ? row.enabled : true,
            loginMethod:body.retainCredentials ? row.loginMethod : body.account ? "password" : "session",
            nextRunAt:"2026-11-27T04:00:00Z",preset:body.preset,lastRun:null};
          if (row) Object.assign(row,next); else plans.push(next);
        }
        if (url.endsWith("/time")) row.time = body.time;
        if (url.endsWith("/toggle")) row.enabled = body.enabled;
        if (url.endsWith("/retry") || url.endsWith("/resume")) {
          row.canRetry = row.canResume = false;
          row.lastRun.retryAt = "2026-11-27T04:10:00Z";
        }
        if (url.endsWith("/delete")) plans.splice(plans.indexOf(row),1);
        result = {schedules:structuredClone(plans),savedLogins:deviceState.testLogins || []};
      }
      return {ok:true,json:async()=>result};
    } });
  for (const script of scripts) vm.runInContext(fs.readFileSync(path.join(dist,script),"utf8"),ctx,{filename:script});
  await waits();
  elements.get("login-method").value ||= "session";
  return {elements,requests,plans,destination,poll:polling,events,ctx,submit:() => elements.get("preset").events.submit({preventDefault(){}})};
}
const target1 = "110904:13-20E", target2 = "110804:13-15E";
const order = {id:"test-1",label:"每日材料",frequency:"daily",time:"12:00",run:{
  mode:"daily",targetIds:[target1,target2],count:6,budget:"count",candy:false,limbo:{enabled:true,manualFrom:5},
}};
const encoded = o => "#" + new URLSearchParams({order:JSON.stringify(o)});

test("an immediate order can auto-select one local login, explicit session choice survives polling",async()=>{
  const device={state:"ready",testLogins:[{source:"schedule",id:"stored",label:"一号"}]};
  const page=await open(encoded({...order,frequency:"once"}),true,true,device), get=id=>page.elements.get(id);
  assert.equal(get("login-method").value,"stored");
  assert.equal(get("login-source").value,"schedule:stored");
  assert.ok(get("password").disabled);
  get("login-method").value="session"; get("login-method").events.change(); await page.poll();
  assert.equal(get("login-method").value,"session");
  get("login-method").value="stored"; get("login-method").events.change();
  await page.submit();
  assert.deepEqual(page.requests.at(-1).body.savedLogin,{source:"schedule",id:"stored"});
  assert.equal(Object.hasOwn(page.requests.at(-1).body,"password"),false);
});

test("a login failure shows the blocker before any settlement has been checked", async () => {
  const reason = "当前停在官方登录页，请选择密码登录或先在游戏内登录。";
  const state = {state:"incomplete",message:"免费意志解析结算 0 次，材料关卡结算 0 次。 " + reason,
    preset:order.run,freeCompleted:0,completed:0,phases:{login:{state:"failed",message:reason}}};
  const {elements}=await open("",true,true,state);
  assert.equal(elements.get("message").textContent,reason);
  assert.ok(elements.get("live").find("目标关卡结算次数待核对"));
});

test("an immediate commission explains automatic startup, follows the boot receipt and prevents duplicate submission", async () => {
  const once = encoded({...order,frequency:"once"});
  const state = {state:"ready",message:"本机执行器已连接"};
  const page = await open(once,true,true,state);
  const get = id => page.elements.get(id);
  assert.equal(get("manual-start-hint").hidden,false);
  assert.match(get("manual-start-hint").textContent,/自动打开.*MuMu.*连接就绪/);
  Object.assign(state,{state:"starting",message:"正在等待 MuMu 启动",preset:order.run,
    phases:{startEmulator:{state:"running",message:"正在等待 MuMu 启动"}}});
  await Promise.all([page.submit(),page.submit()]);
  assert.equal(page.requests.filter(r=>r.url==="/api/run").length,1);
  assert.equal(get("notice").hidden,true);
  assert.equal(get("check").disabled,true);
  assert.ok(get("live").find("启动 MuMu · 正在执行 · 正在等待 MuMu 启动"));
  const secondTab = await open(once,true,true,state);
  assert.equal(secondTab.elements.get("run").disabled,true);
  await secondTab.submit();
  assert.equal(secondTab.requests.some(r=>r.method==="POST"),false);
  Object.assign(state,{state:"blocked",message:"启动等待超时",phases:{startEmulator:{state:"failed",message:"启动等待超时"}}});
  await page.poll();
  assert.equal(get("message").textContent,"启动等待超时");
  assert.ok(get("live").find("启动 MuMu · 未能就绪 · 启动等待超时"));
  assert.ok(get("live").find("游戏任务尚未开始。请按启动回执中的提示检查 MuMu 实例，再提交委托。"));
  assert.equal(get("notice").hidden,true);
});

test("the automatic startup hint is limited to immediate commissions on a compatible local executor", async () => {
  const old = await open(encoded({...order,frequency:"once"}),true,false);
  assert.equal(old.elements.get("manual-start-hint").hidden,false);
  assert.match(old.elements.get("manual-start-hint").textContent,/当前执行器需要先打开 MuMu/);
  const daily = await open(encoded(order));
  assert.equal(daily.elements.get("manual-start-hint").hidden,true);
});

test("battle speed is a fixed preview rule and only verified battle evidence certifies double speed", async () => {
  for (const run of [order.run,{mode:"limbo",limbo:{enabled:true,manualFrom:5}}]) {
    const state={state:"running",preset:run};
    const {elements,poll}=await open(encoded({...order,run}),true,true,state);
    const live=elements.get("live");
    assert.ok(elements.get("order-details").children.some(el=>el.textContent.includes("将核对并使用二倍速")));
    assert.ok(live.find("战斗速度 · 二倍速待核对"));
    state.battleSpeed={state:"pending"};
    await poll();
    assert.ok(live.find("战斗速度 · 二倍速待核对"));
    state.battleSpeed={state:"direct",message:"材料关卡"};
    await poll();
    assert.ok(live.find("战斗速度 · 游戏内直接复现 · 材料关卡"));
    state.battleSpeed={state:"verified",message:"已读取 HUD"};
    await poll();
    assert.ok(live.find("战斗速度 · 战斗画面已核实二倍速 · 已读取 HUD"));
  }
});

test("optional story progress is previewed before farming and survives plan editing", async () => {
  const {elements,submit,plans} = await open("#new"), get=id=>elements.get(id);
  const preview=()=>get("local-draft").events.submit({preventDefault(){}});
  assert.equal(get("local-story").checked,false);
  get("local-story").checked=true;
  get("local-frequency").value="daily"; get("local-frequency").events.change();
  preview();
  const steps=get("order-details").children.map(row=>row.textContent);
  const story=steps.findIndex(text=>text.includes("当期主线"));
  assert.ok(story>=0 && story<steps.findIndex(text=>text.includes("免费意志解析")));
  await submit(); assert.equal(plans[0].preset.storyProgress,true);
  get("schedules").find("编辑计划").events.click(); assert.equal(get("local-story").checked,true);
  get("local-story").checked=false; preview(); await submit(); assert.ok(!Object.hasOwn(plans[0].preset,"storyProgress"));
});

test("standalone exploration keeps the current session and suppresses all daily and saved-login settings",async()=>{
  const {elements,requests,plans,submit} = await open("#new",true,true,{state:"ready",testLogins:[{source:"schedule",id:"s1",label:"本机存档"}]});
  const get=id=>elements.get(id);
  get("local-frequency").value="daily";get("local-close").checked=true;get("login-method").value="stored";
  get("local-mode").value="exploration";get("local-mode").events.change();
  assert.equal(get("local-frequency").value,"once");assert.equal(get("local-close-row").hidden,true);
  get("local-draft").events.submit({preventDefault(){}});
  assert.equal(get("login-options").hidden,true);assert.equal(get("manual-start-hint").hidden,true);
  assert.ok(get("order-details").children.some(row=>row.textContent.includes("十个探索关卡")));
  await submit();
  assert.deepEqual(requests.at(-1).body,{mode:"exploration",candy:false});
  assert.equal(plans.length,0);
});

test("exploration recovery button posts the exact reported result stage",async()=>{
  const {elements,requests}=await open("",true,true,{state:"incomplete",reviewExplorationStage:18,
    preset:{mode:"exploration",candy:false}});
  const button=elements.get("review-exploration");
  assert.equal(button.hidden,false);
  assert.equal(button.disabled,false);
  await button.events.click();
  assert.deepEqual(requests.find(req=>req.url==="/api/run").body,{mode:"exploration",candy:false,reviewStage:18});
});

test("Lucidscape receipts distinguish existing progress from new wins and pending rewards",async()=>{
  const device={state:"running",preset:{mode:"lucidscape",candy:false},completed:0,
    phases:{lucid1:{state:"done"},lucid2:{state:"done"},lucid3h1:{state:"done"}}};
  const {elements}=await open("",true,true,device);
  const live=elements.get("live");
  assert.ok(live.find("已核实通关片段 2/4 · 本单新增胜场 1"));
  assert.ok(live.find("首通酬劳待核对"));
  assert.ok(!live.find("目标关卡已核对结算 0 次"));
});

test("Lucidscape preview submits a one-off order to the local worker",async()=>{
  const {elements,requests,submit}=await open("#new",true,true,{state:"ready"});
  const get=id=>elements.get(id);
  get("local-mode").value="lucidscape";
  get("local-mode").events.change();
  assert.equal(get("local-frequency").value,"once");
  get("local-draft").events.submit({preventDefault(){}});
  assert.ok(get("order-details").children.some(row=>row.textContent.includes("醒梦片段")));
  assert.ok(!requests.some(r=>r.method==="POST"));
  await submit();
  assert.equal(requests.at(-1).url,"/api/run");
  assert.deepEqual(requests.at(-1).body,{mode:"lucidscape",candy:false,account:"",password:"",sdkConsent:false});
});

test("Silence can be ordered alone or added to a daily plan, only on explicit selection",async()=>{
  for (const mode of ["silence","daily"]) {
    const {elements,requests,submit}=await open("#new",true,true,{state:"ready"});
    const get=id=>elements.get(id);
    get("local-mode").value=mode;
    get("local-mode").events.change();
    assert.ok(!get("local-silence").checked);
    if (mode==="daily") {
      get("local-silence").checked=true;
      get("local-frequency").value="daily";
      get("local-time").value="12:00";
    }
    get("local-draft").events.submit({preventDefault(){}});
    assert.ok(get("order-details").children.some(row=>row.textContent.includes("演绎一局")));
    await submit();
    const post=requests.filter(row=>row.method==="POST").pop();
    assert.equal(post.url,mode==="daily"?"/api/schedules/save":"/api/run");
    if (mode==="daily") assert.equal(post.body.preset.silence,true);
    else assert.equal(post.body.mode,"silence");
  }
});

test("chapter one previews and submits once using session, explicit credentials or saved login",async()=>{
  for (const method of ["session","password","stored"]) {
    const device={state:"ready",testLogins:method==="stored"?[{source:"schedule",id:"s1",label:"本机存档"}]:[]};
    const {elements,requests,plans,submit}=await open("#new",true,true,device),get=id=>elements.get(id);
    get("local-frequency").value="daily";get("local-limbo").checked=true;
    get("local-mode").value="chapterOne";get("local-mode").events.change();
    assert.equal(get("local-material-section").hidden,true);
    assert.equal(get("local-frequency").value,"once");
    get("local-draft").events.submit({preventDefault(){}});
    assert.ok(get("order-details").children.some(row=>row.textContent.includes("在我们的时代里")));
    assert.equal(get("login-options").hidden,false);
    get("login-method").value=method;get("login-method").events.change();
    if (method==="password") {
      get("account").value="sample";get("password").value="example";get("sdk-consent").checked=true;
    }
    assert.equal(requests.some(r=>r.method==="POST"),false);
    await submit();
    assert.equal(requests.at(-1).url,"/api/run");
    const expected=method==="stored"?{savedLogin:{source:"schedule",id:"s1"}} :
      {account:method==="password"?"sample":"",password:method==="password"?"example":"",sdkConsent:method==="password"};
    assert.deepEqual(requests.at(-1).body,{mode:"chapterOne",candy:false,...expected});
    assert.equal(plans.length,0);
  }
});

test("chapter receipts keep the last verified clear, wins and dialogue separately on interruption",async()=>{
  const device={state:"incomplete",preset:{mode:"chapterOne",candy:false},finishedAt:"2026-11-29T03:00:00Z",
    phases:{chapterOne:{state:"unverified",message:"正在核对后续关卡。"}},
    chapterProgress:{chapter:1,confirmedStages:["神秘学家","下一个目标"],wins:1,dialogs:5,lastStage:"第三关"}};
  const {elements}=await open("",true,true,device), live=elements.get("live");
  assert.ok(live.find("第一章已核实通关 2 关 · 神秘学家、下一个目标"));
  assert.ok(live.find("本次战斗胜利 1 场"));
  assert.ok(live.find("本次剧情交互 5 次"));
  assert.ok(live.find("最近核对关卡 · 第三关"));
});

test("a fresh standalone limbo order previews both teams and the handoff; a noon plan remains editable", async () => {
  const {elements,requests,submit,plans} = await open("#new"), get = id => elements.get(id);
  function choose(id,value) { get(id).value=value; get(id).events.change(); }
  choose("local-mode","limbo");
  assert.equal(get("local-story").disabled,true);
  assert.equal(get("local-material-section").hidden,true);
  assert.equal(get("local-budget-row").hidden,true);
  assert.equal(get("local-boundary").hidden,false);
  assert.match(get("local-limbo-hint").textContent,/EX-1 至 EX-4.*EX-5 至 EX-7 手动接手.*上半场使用第一编队，下半场使用第二编队/);
  choose("local-frequency","daily");
  get("local-close").checked=true;
  get("local-draft").events.submit({preventDefault(){}});
  assert.equal(get("frequency").textContent,"每日 12:00 · 北京时间");
  assert.equal(requests.some(r=>r.method==="POST"),false);
  await submit();
  assert.deepEqual(plans[0].preset,{mode:"limbo",limbo:{enabled:true,manualFrom:5},candy:false,closeEmulator:true});
  get("schedules").find("编辑计划").events.click();
  choose("local-from","3");
  get("local-draft").events.submit({preventDefault(){}});
  await submit();
  assert.equal(plans.length,1);
  assert.equal(plans[0].preset.limbo.manualFrom,3);
  assert.equal(requests.some(r=>r.url==="/api/run"),false);
});

test("one-off replay explicitly authorizes only a selected automatic floor; changes cannot carry a replay into daily", async () => {
  const {elements,requests,submit} = await open("#new"), get = id => elements.get(id);
  function choose(id,value) { get(id).value=value; get(id).events.change(); }
  choose("local-mode","limbo");
  assert.deepEqual(get("local-retest").children.map(o=>o.value),["","1","2","3","4"]);
  choose("local-retest","4");
  choose("local-from","4");
  assert.equal(get("local-retest").value,"");
  choose("local-retest","3");
  choose("local-frequency","daily");
  assert.equal(get("local-retest").value,"");
  choose("local-frequency","once");
  choose("local-retest","1");
  choose("local-mode","daily");
  assert.equal(get("local-material-section").hidden,false);
  assert.equal(get("local-retest").value,"");
  choose("local-mode","limbo");
  choose("local-retest","2");
  get("local-draft").events.submit({preventDefault(){}});
  assert.match(get("order-details").children[1].textContent,/仅重新挑战 EX-2.*仅允许重置 EX-2/);
  assert.equal(get("run").disabled,true);
  await submit();
  assert.equal(requests.some(r=>r.method==="POST"),false);
  get("retest-confirm").checked=true; get("retest-confirm").events.change();
  assert.equal(get("run").disabled,false);
  choose("login-method","password"); get("account").value="test"; get("password").value="temporary";
  await submit();
  assert.equal(requests.at(-1).url,"/api/run");
  assert.deepEqual(requests.at(-1).body,{mode:"limbo",limbo:{enabled:true,manualFrom:4,testFloor:2},candy:false,
    account:"test",password:"temporary",sdkConsent:false});
});

test("an old executor and an imported recurring replay cannot submit a reset",async ()=>{
  const preset={mode:"limbo",limbo:{enabled:true,manualFrom:5,testFloor:1},candy:false};
  const old=await open(encoded({...order,run:preset,frequency:"once"}),true,false);
  old.elements.get("retest-confirm").checked=true; old.elements.get("retest-confirm").events.change();
  assert.equal(old.elements.get("run").disabled,true);
  await old.submit();
  assert.equal(old.requests.some(r=>r.method==="POST"),false);
  const daily=await open(encoded({...order,run:preset,frequency:"daily"}));
  assert.equal(daily.elements.get("incoming").hidden,true);
  await daily.submit();
  assert.equal(daily.requests.some(r=>r.method==="POST"),false);
});

test("a copied standalone replay drops reset consent and a refresh keeps earned halves separate from pending progress",async ()=>{
  const preset={mode:"limbo",limbo:{enabled:true,manualFrom:4,testFloor:2},closeEmulator:true};
  const state={state:"incomplete",finishedAt:"2026-11-28T09:00:00Z",preset,
    limboCompleted:1,limboReceipts:[{floor:2,half:1,team:1}],limboProgress:{reason:"pending",floor:2,half:2},
    phases:{limbo:{state:"unverified",message:"下半场尚无结算证据"}}};
  const {elements,requests,submit}=await open("",true,true,state), get=id=>elements.get(id);
  assert.ok(get("live").find("EX-2 · 上半场 · 第一编队 · 胜利已确认"));
  assert.ok(get("live").find("EX-2 · 下半场 · 挑战结果待核实"));
  assert.ok(get("live").find("深眠域 · 待核实 · 下半场尚无结算证据"));
  get("copy-receipt").events.click();
  assert.equal(requests.some(r=>r.method==="POST"),false);
  assert.equal(get("retest-confirm-row").hidden,true);
  assert.equal(get("password").value,"");
  await submit();
  assert.deepEqual(requests.at(-1).body.limbo,{enabled:true,manualFrom:4});
  assert.equal(requests.at(-1).body.closeEmulator,true);
  const handed=await open("",true,true,{state:"incomplete",preset:{mode:"limbo",limbo:{enabled:true,manualFrom:5}},
    limboCompleted:0,limboProgress:{floor:5,reason:"manual"},phases:{limbo:{state:"manual"}}});
  assert.ok(handed.elements.get("live").find("EX-5 · 手动接手"));
  assert.ok(handed.elements.get("live").find("深眠域本次胜利场数待核对"));
});

test("resuming a live limbo scene requires its current receipt and a same-account confirmation",async ()=>{
  const state={state:"incomplete",finishedAt:"2026-11-28T09:00:00Z",preset:{mode:"limbo",limbo:{enabled:true,manualFrom:5,testFloor:2}},
    canResumeLimbo:false,limboResumeId:"original",limboCompleted:1,limboReceipts:[{floor:2,half:1,team:1}]};
  const {elements,requests,ctx,poll}=await open("",true,true,state), resume=elements.get("resume-limbo");
  assert.equal(resume.hidden,true);
  await resume.events.click();
  state.canResumeLimbo=true; await poll();
  assert.equal(resume.hidden,false);
  let prompt;
  ctx.window.confirm=msg=>{prompt=msg;return false};
  await resume.events.click();
  assert.match(prompt,/已切换账号，请取消/);
  assert.equal(requests.some(r=>r.method==="POST"),false);
  ctx.window.confirm=()=>true;
  await resume.events.click();
  assert.equal(requests.at(-1).url,"/api/limbo/resume");
  assert.deepEqual(requests.at(-1).body,{id:"original"});
  state.state="running"; await poll();
  assert.equal(resume.hidden,true);
  state.state="incomplete"; state.limboResumeId=null; await poll();
  assert.equal(resume.hidden,true);
  state.limboResumeId="other"; state.preset.mode="daily"; await poll();
  assert.equal(resume.hidden,true);
});

test("account profiles keep separate presets, order, receipts and secrets",async ()=>{
  const queue = {profiles:[],plan:{ids:[],enabled:false,time:"12:00",nextRunAt:null},run:null};
  const calls = [];
  function api(url,body,options) {
    if (body) {
      assert.equal(options.headers["X-Timekeeper-Token"],"session-token");
      calls.push({url,body});
    }
    if (url.endsWith("/profiles/save")) {
      const p = queue.profiles.find(p=>p.id===body.id);
      const row = {id:p?.id || "p"+(queue.profiles.length+1),label:body.label,preset:body.preset};
      if (p) Object.assign(p,row); else queue.profiles.push(row);
    }
    if (url.endsWith("/queue/save")) queue.plan={...body,nextRunAt:"2026-11-28T04:00:00Z"};
    if (url.endsWith("/queue/run")) queue.run={id:"r",source:"manual",state:"running",startedAt:"2026-11-27T04:00:00Z",
      items:body.ids.map((id,i)=>({id,label:queue.profiles.find(p=>p.id===id).label,state:i===0?"running":"pending"}))};
    return structuredClone(queue);
  }
  const {elements,poll}=await open("",true,true,undefined,api), get=id=>elements.get("queue-"+id);
  get("panel").open = true;
  await get("panel").events.toggle(); await waits();
  assert.equal(calls.length,0);
  for (const [i,name] of ["甲","乙"].entries()) {
    get("add").events.click(); get("name").value=name;
    get("account").value="user"+i; get("password").value="password"+i; get("consent").checked=i===0;
    if (!i) {get("add-material").events.click(); get("budget").value="count"; get("count").value="3";get("story").checked=true;}
    await get("editor").events.submit({preventDefault(){}});
    const sent=calls.at(-1).body;
    assert.equal(sent.preset.closeEmulator,true); assert.equal(sent.preset.candy,false);
    assert.equal(sent.sdkConsent,i===0); assert.equal(sent.preset.targets.length,i===0?2:1);
    assert.equal(sent.preset.count,i===0?3:999);
    assert.equal(sent.preset.storyProgress,i===0?true:undefined);
    assert.equal(get("password").value,""); assert.equal(get("editor").hidden,true);
  }
  get("profiles").children[0].find("编辑").events.click();
  assert.equal(get("story").checked,true);
  assert.equal(get("login").hidden,true); assert.equal(get("account").value,"");
  get("name").value="甲修改";
  await get("editor").events.submit({preventDefault(){}});
  assert.equal(calls.at(-1).body.retainCredentials,true); assert.ok(!("password" in calls.at(-1).body));
  for (const index of [0,1]) {
    const c = get("profiles").children[index].children[0].children[0]; c.checked=true; c.events.change();
  }
  get("profiles").children[1].find("上移").events.click();
  get("daily").checked=true; get("daily").events.change(); get("time").value="12:30";
  await get("save").events.click();
  assert.deepEqual(calls.at(-1).body,{ids:["p2","p1"],time:"12:30",enabled:true});
  assert.ok(calls.every(c=>c.url!=="/api/queue/run"));
  await get("now").events.click();
  assert.deepEqual(calls.at(-1).body,{ids:["p2","p1"]});
  assert.ok(get("controls").disabled);
  queue.run.state="incomplete"; queue.run.items[0].state="failed"; queue.run.items[0].receipt={state:"failed",message:"登录未核实",phases:{}};
  await poll(); await waits();
  assert.ok(get("results").find("乙 · 失败")); assert.ok(get("results").find("甲修改 · 未开始"));
  assert.ok(!get("controls").disabled);
});

test("approved service shows its dates and queue time even with the manually selected daily queue off",async()=>{
  const p={id:"term",label:"委托账号",preset:{mode:"daily",count:1},serviceStatus:"active",
    serviceTerm:{requestId:"term-1",fromDay:"2026-11-25",untilDay:"2026-12-24"}};
  const queue={profiles:[p],plan:{ids:[],enabled:false,time:"12:00",serviceNextAt:"2026-11-28T04:00:00Z"},run:null};
  const page=await open("",true,true,undefined,()=>structuredClone(queue));
  const get=id=>page.elements.get("queue-"+id);
  get("panel").open=true; await get("panel").events.toggle();await waits();
  assert.equal(get("time-row").hidden,false); assert.equal(get("daily").checked,false);
  assert.ok(get("profiles").find("服务中 · 2026-11-25 至 2026-12-24（北京时间，含首尾两日）"));
  assert.match(get("plan-status").textContent,/限期委托自动执行/);
});

test("a password plan can become a queue profile with one click and no credential input",async()=>{
  const queue={profiles:[],plan:{ids:[],enabled:false,time:"12:00"},run:null};
  const calls=[];
  const page=await open("",true,true,undefined,(url,body)=>{
    if (body) {
      calls.push({url,body});
      queue.profiles.push({id:"profile-1",sourcePlanId:body.id,label:"我的日常",preset:{mode:"daily",count:1}});
    }
    return structuredClone(queue);
  });
  page.plans.push({id:"plan-1",label:"我的日常",loginMethod:"password",preset:{mode:"daily",count:1}},
    {id:"session",label:"当前会话",loginMethod:"session",preset:{mode:"daily"}});
  const get=id=>page.elements.get("queue-"+id);
  get("panel").open=true; await page.poll(); await waits();
  assert.equal(get("import-row").hidden,false);
  assert.equal(get("import-plan").value,"plan-1");
  assert.equal(get("import-plan").children.length,1);
  await get("import").events.click();
  assert.deepEqual(calls,[{url:"/api/profiles/from-plan",body:{id:"plan-1"}}]);
  assert.equal(get("import-row").hidden,true);
  assert.ok(get("profiles").find("我的日常"));
});

test("single and all profile shortcuts run exactly their displayed accounts without saving the daily plan",async()=>{
  const profiles=["甲","乙","丙"].map((label,i)=>({id:"p"+i,label,preset:{mode:"daily",targets:[],count:1}}));
  const queue={profiles,plan:{ids:["p1"],enabled:true,time:"12:00"},run:null}, calls=[];
  const page=await open("",true,true,undefined,(url,body)=>{
    if (body) calls.push({url,body});
    return structuredClone(queue);
  });
  const get=id=>page.elements.get("queue-"+id);
  get("panel").open=true; get("panel").events.toggle(); await waits();
  await get("profiles").children[0].find("执行此号一次").events.click();
  await get("all").events.click();
  assert.deepEqual(calls,[
    {url:"/api/queue/run",body:{ids:["p1"]}},
    {url:"/api/queue/run",body:{ids:["p1","p0","p2"]}},
  ]);
});

test("old hosted console bookmarks forward only the normalized draft into local confirmation", async () => {
  const plain = await open();
  assert.ok(plain.elements.get("incoming").hidden);
  assert.deepEqual(plain.requests.map(r=>r.method),["GET","GET"]);
  const preview = await open(encoded({...order,password:"discarded",account:"discarded"}),false);
  const target = new URL(preview.destination);
  assert.equal(target.origin,"http://127.0.0.1:4799");
  const forwarded = JSON.parse(new URLSearchParams(target.hash.slice(1)).get("order"));
  assert.equal(forwarded.id,order.id);
  assert.equal(forwarded.time,order.time);
  assert.deepEqual(forwarded.run.targetIds,order.run.targetIds);
  assert.equal(Object.hasOwn(forwarded,"password"),false);
  assert.equal(Object.hasOwn(forwarded,"account"),false);
  assert.equal(preview.requests.length,0);
  assert.equal((await open("",false)).destination,"./");
  assert.equal((await open("#order=broken",false)).destination,"./");
});

test("overview, draft and confirmation share one workspace and leaving it discards credentials", async () => {
  const {elements,requests}=await open(), get=id=>elements.get(id);
  const views=()=>["receipt-panel","schedules-panel","additional-tools","local-builder","incoming"]
    .filter(id=>!get(id).hidden);
  assert.deepEqual(views(),["receipt-panel","schedules-panel","additional-tools"]);
  get("new-local-order").events.click();
  assert.deepEqual(views(),["local-builder"]);
  get("local-draft").events.submit({preventDefault(){}});
  assert.deepEqual(views(),["incoming"]);
  get("login-method").value="password"; get("login-method").events.change();
  get("account").value="sample"; get("password").value="sample"; get("sdk-consent").checked=true;
  get("return-overview").events.click();
  assert.equal(get("password").value,"");
  assert.equal(get("account").value,"");
  assert.equal(get("sdk-consent").checked,false);
  assert.ok(get("run").disabled);
  assert.deepEqual(views(),["receipt-panel","schedules-panel","additional-tools"]);
  assert.ok(requests.every(r=>r.method==="GET"));
});

test("a saved linked schedule opens without replacing the existing plan, including after returning to edit", async () => {
  const page=await open(encoded({...order,time:"18:35"})), get=id=>page.elements.get(id);
  assert.ok(!get("edit-local-order").hidden);
  page.plans.push({...order,time:"12:00",loginMethod:"password",enabled:true,preset:{mode:"daily"}});
  await page.poll();
  assert.ok(get("run").disabled);
  assert.match(get("legacy-order-hint").textContent,/编辑计划/);
  await page.submit();
  get("edit-local-order").events.click();
  assert.equal(get("local-time").value,"18:35");
  get("local-draft").events.submit({preventDefault(){}});
  assert.ok(get("run").disabled);
  await page.submit();
  assert.ok(page.requests.every(r=>r.method==="GET"));
});

test("a legacy candy link needs an edited existing-stamina preview before an order can be submitted", async () => {
  const page=await open("#mode=mainline&stage=13-20E&count=1&candy=1"), get=id=>page.elements.get(id);
  assert.ok(get("run").disabled);
  assert.match(get("legacy-order-hint").textContent,/糖果/);
  await page.submit();
  get("edit-local-order").events.click();
  get("local-draft").events.submit({preventDefault(){}});
  assert.ok(!get("run").disabled);
  assert.ok(page.requests.every(r=>r.method==="GET"));
  await page.submit();
  assert.equal(page.requests.at(-1).body.candy,false);
});

test("editing a new linked schedule keeps its creation id without borrowing saved credentials", async () => {
  const page=await open(encoded(order)), get=id=>page.elements.get(id);
  get("edit-local-order").events.click();
  get("local-time").value="10:15";
  get("local-draft").events.submit({preventDefault(){}});
  await page.submit();
  const saved=page.requests.at(-1).body;
  assert.equal(saved.id,order.id);
  assert.equal(saved.createOnly,true);
  assert.equal(saved.time,"10:15");
  assert.ok(!saved.editExisting && !saved.retainCredentials);
});

test("cold-start receipt identifies the current queue account before a game step",async ()=>{
  const {elements}=await open("",true,true,{state:"starting",message:"正在启动 MuMu",preset:{
    mode:"daily",target:{id:target1,stage:"13-20E"},count:999,budget:"all"
  },queueProgress:{label:"第二位",index:2,count:3,state:"starting"},
  phases:{startEmulator:{state:"running",message:"正在确认实例"}}});
  const live=elements.get("live");
  assert.ok(live.find("正在启动　队列账号 2/3 · 第二位　当前步骤 · 启动 MuMu"));
  assert.ok(live.find("启动 MuMu · 正在执行 · 正在确认实例"));
});

test("safe retry appears only with a server grant and submits just the schedule id after confirmation",async ()=>{
  const {plans,requests,elements,poll,ctx}=await open();
  plans.push({id:"test-safe",label:"安全重试测试",time:"12:00",enabled:true,preset:{mode:"daily"},
    lastRun:{state:"failed",message:"未执行日常",phases:{}}});
  await poll();
  const listing=elements.get("schedules");
  assert.ok(!listing.find("安全重试此计划"));
  plans[0].canRetry=true; await poll();
  const button=listing.find("安全重试此计划");
  assert.ok(button);
  ctx.window.confirm=()=>false; await button.events.click();
  assert.ok(requests.every(r=>r.method==="GET"));
  ctx.window.confirm=()=>true; await button.events.click();
  const sent=requests.filter(r=>r.method==="POST");
  assert.equal(sent.length,1); assert.equal(sent[0].url,"/api/schedules/retry");
  assert.deepEqual(sent[0].body,{id:"test-safe"});
  assert.ok(!listing.find("安全重试此计划"));
});

test("same-order resume previews only server-authorized remaining phases and retains settled counts",async ()=>{
  const {plans,requests,elements,poll,ctx}=await open();
  const row={id:"daily-original",label:"原定时单",time:"12:00",enabled:true,preset:{mode:"daily",count:999,budget:"all"},
    canResume:true,resumePhases:["freeAnalysis","logout","closeEmulator"],lastRun:{state:"incomplete",completed:8,freeCompleted:1,phases:{
      freeAnalysis:{state:"unverified"},material:{state:"done"}}}};
  plans.push(row); await poll();
  const list=elements.get("schedules");
  assert.ok(!list.find("安全重试此计划"));
  assert.ok(list.find("原单累计 · 免费意志解析已结算 1 次，材料已结算 8 次"));
  const button=list.find("续办未核实项目");
  ctx.window.confirm=prompt=>{assert.match(prompt,/意志解析 07、退出游戏、关闭 MuMu/);assert.match(prompt,/材料关卡将跳过/);return false;};
  await button.events.click(); assert.ok(requests.every(r=>r.method==="GET"));
  ctx.window.confirm=()=>true; await button.events.click();
  const sent=requests.filter(r=>r.method==="POST");
  assert.deepEqual(sent.map(r=>[r.url,r.body]),[["/api/schedules/resume",{id:"daily-original"}]]);
  assert.match(elements.get("notice").textContent,/已预约续办未核实项目，北京时间 .*12:10/);
  assert.ok(!list.find("续办未核实项目")); assert.equal(row.lastRun.completed,8);
  row.canRetry=true; row.canResume=true; row.resumePhases=["material"]; await poll();
  assert.ok(!list.find("续办未核实项目")); assert.ok(!list.find("安全重试此计划"));
});

test("historical material admission review is distinct from victories, raw attempts and resume permission",async ()=>{
  const {plans,elements,poll,requests}=await open();
  const material={id:target1,stage:"13-20E",state:"insufficient",completed:3};
  const review={noEntry:true,stage:material.stage,availableAP:7,costAP:25,completed:3,observedAt:"2026-11-27T02:00:00Z",taskId:"200005"};
  const last={state:"incomplete",completed:3,freeCompleted:1,phases:{material:{state:"done"}},materialResults:[material],
    materialReview:review,previousAttempts:[{state:"incomplete",completed:3,phases:{material:{state:"unverified"}},materialResults:[{...material,state:"unverified"}]}]};
  plans.push({id:"p",label:"历史复核",enabled:true,time:"12:00",preset:{mode:"daily",count:999,budget:"all"},
    lastRun:last,canResume:true,resumePhases:["wilderness","logout","closeEmulator"]});
  await poll();
  const list=elements.get("schedules");
  assert.ok(list.find("历史入场复核 · 翡翠石板 · 13-20 命运的一截 · 厄险 · 2026/11/27 10:00（北京时间）活性 7，入场需 25。最后一次尝试未入场，未增加胜利次数。"));
  assert.ok(list.find("目标关卡已核对结算 3 次"));
  assert.ok(list.find("续办未核实项目"));
  assert.ok(list.find("翡翠石板 · 13-20 命运的一截 · 厄险 · 已核对胜利 3 次，回执未记录掉落明细 · 结算待核实"));
  assert.ok(requests.every(r=>r.method==="GET"));
});

test("a local daily order previews and edits a one-to-three material rotation before submitting", async () => {
  const {elements,requests,submit} = await open();
  const get = id => elements.get(id);
  const preview = () => get("local-draft").events.submit({preventDefault(){}});
  const row = i => get("local-materials").children[i].children[1];
  assert.equal(get("local-builder").hidden,true);
  get("new-local-order").events.click();
  assert.equal(get("local-builder").hidden,false);
  assert.equal(row(0).querySelector("[data-material-stage]").value,target1);
  get("add-local-material").events.click();
  assert.equal(row(1).querySelector("[data-material-stage]").value,"110804:14-20E");
  assert.ok(!row(1).querySelector("[data-material]").children.some(option=>option.value==="翡翠石板"));
  get("add-local-material").events.click();
  get("add-local-material").events.click();
  assert.equal(get("local-materials").children.length,3);
  assert.equal(get("add-local-material").hidden,true);
  get("local-materials").find("移除材料 3").events.click();
  const stage = row(1).querySelector("[data-material-stage]");
  stage.value=target2; stage.events.change();
  get("local-budget").value="count"; get("local-budget").events.change();
  get("local-count").value="5";
  get("local-frequency").value="daily"; get("local-frequency").events.change();
  get("local-limbo").checked=true; get("local-limbo").events.change();
  preview();
  assert.equal(get("local-builder").hidden,true);
  assert.equal(get("frequency").textContent,"每日 12:00 · 北京时间");
  assert.ok(requests.every(r=>r.method==="GET"));
  get("edit-local-order").events.click();
  assert.ok(get("incoming").hidden);
  assert.equal(get("local-time").value,"12:00");
  get("local-time").value="16:25";
  preview();
  get("login-method").value="password"; get("login-method").events.change();
  assert.equal(get("sdk-consent").checked,false);
  get("account").value="test"; get("password").value="test-password"; get("sdk-consent").checked=true;
  await submit();
  const sent=requests.at(-1);
  assert.equal(sent.url,"/api/schedules/save");
  assert.equal(sent.body.time,"16:25");
  assert.equal(sent.body.sdkConsent,true);
  assert.equal(sent.body.preset.count,5);
  assert.equal(sent.body.preset.candy,false);
  assert.equal(sent.body.preset.limbo.manualFrom,5);
  assert.deepEqual(sent.body.preset.targets.map(t=>t.id),[target1,target2]);
  assert.equal(get("sdk-consent").checked,false);
  get("new-local-order").events.click();
  preview();
  assert.equal(get("login-method").value,"session");
  await submit();
  assert.equal(requests.at(-1).url,"/api/run");
  assert.equal(requests.at(-1).body.budget,"all");
  assert.equal(requests.at(-1).body.sdkConsent,false);
  assert.ok(!requests.at(-1).body.closeEmulator);
  assert.equal(requests.at(-1).body.targets.length,1);
  assert.ok(!requests.at(-1).body.limbo);
});

test("recurring order explicitly submits normalized targets plus local credentials; timer actions do not run orders", async () => {
  const {elements,requests,submit,plans} = await open(encoded(order));
  assert.ok(!elements.get("incoming").hidden);
  assert.ok(!elements.get("run").disabled);
  assert.equal(elements.get("frequency").textContent,"每日 12:00 · 北京时间");
  assert.ok(elements.get("order-details").children.some(el=>el.textContent.includes("13-20") && el.textContent.includes("13-15") && el.textContent.includes("合计最多 6")));
  assert.equal(requests.filter(r=>r.method==="POST").length,0);
  elements.get("login-method").value = "password";
  elements.get("login-method").events.change();
  elements.get("account").value = "example"; elements.get("password").value = "sample";
  await submit();
  const saved = requests.at(-1);
  assert.equal(saved.url,"/api/schedules/save");
  assert.equal(saved.body.password,"sample");
  assert.equal(saved.body.sdkConsent,false);
  assert.deepEqual(saved.body.preset.targets.map(r=>r.stage),["13-20E","13-15E"]);
  assert.equal(saved.body.preset.limbo.manualFrom,5);
  assert.equal(elements.get("password").value,"");
  assert.ok(elements.get("run").disabled);
  const list = elements.get("schedules");
  await list.find("暂停").events.click(); assert.ok(!plans[0].enabled);
  await list.find("恢复").events.click(); assert.ok(plans[0].enabled);
  list.find("编辑计划").events.click();
  elements.get("local-time").value = "18:30";
  elements.get("local-draft").events.submit({preventDefault(){}});
  await submit();
  assert.equal(plans[0].time,"18:30");
  list.find("删除").events.click(); await waits();
  assert.equal(plans.length,0);
  assert.ok(!requests.some(r=>r.url==="/api/run"));
});

test("older runners still accept local orders but cannot receive consent", async () => {
  const {elements,submit,requests} = await open("#new",true,false);
  elements.get("local-draft").events.submit({preventDefault(){}});
  elements.get("login-method").value="password"; elements.get("login-method").events.change();
  assert.equal(elements.get("sdk-consent").disabled,true);
  assert.equal(elements.get("sdk-unavailable").hidden,false);
  elements.get("sdk-consent").checked=true;
  elements.get("account").value="user"; elements.get("password").value="test";
  await submit();
  assert.equal(requests.at(-1).url,"/api/run");
  assert.equal(requests.at(-1).body.sdkConsent,false);
});

test("close MuMu is opt-in on a daily run; previews, saved plans and edits retain the choice", async () => {
  const {elements,requests,plans,submit} = await open("#new");
  const get = id => elements.get(id);
  const preview = () => get("local-draft").events.submit({preventDefault(){}});
  assert.equal(get("local-close").checked,false);
  assert.equal(get("local-close").disabled,false);
  get("local-close").checked=true;
  preview();
  assert.ok(get("order-details").children.at(-1).textContent.includes("关闭本次使用的 MuMu"));
  get("edit-local-order").events.click();
  assert.equal(get("local-close").checked,true);
  preview(); await submit();
  assert.equal(requests.at(-1).url,"/api/run");
  assert.equal(requests.at(-1).body.closeEmulator,true);
  get("new-local-order").events.click();
  assert.equal(get("local-close").checked,false);
  get("local-close").checked=true;
  get("local-frequency").value="daily";
  preview(); await submit();
  assert.equal(plans[0].preset.closeEmulator,true);
  get("schedules").find("编辑计划").events.click();
  assert.equal(get("local-close").checked,true);
  get("local-close").checked=false;
  preview(); await submit();
  assert.ok(!plans[0].preset.closeEmulator);
});

test("an old runner explains an unavailable shutdown and blocks imported close requests", async () => {
  const old = await open("",true,false);
  assert.ok(old.elements.get("local-close").disabled);
  assert.equal(old.elements.get("local-close-hint").hidden,false);
  const imported = await open(encoded({...order,run:{...order.run,closeEmulator:true}}),true,false);
  assert.ok(imported.elements.get("run").disabled);
  assert.equal(imported.elements.get("close-unavailable").hidden,false);
  await imported.submit();
  assert.ok(imported.requests.every(req=>req.method==="GET"));
});

test("closing displays live state, blocks overlapping immediate orders and has no stop action", async () => {
  const state={state:"closing"};
  const {elements,submit,requests,poll} = await open(encoded({...order,frequency:"once"}),true,true,state);
  const get = id => elements.get(id);
  assert.equal(get("message").textContent,"正在关闭 MuMu");
  assert.ok(get("check").disabled);
  assert.ok(get("run").disabled);
  assert.ok(get("stop").hidden && get("stop").disabled);
  await submit();
  await get("stop").events.click();
  assert.ok(requests.every(r=>r.method==="GET"));
  state.state="done";
  await poll();
  assert.equal(get("run").disabled,false);
});

test("the known chapter paging trace has a progress label only while running", async () => {
  const original="画面中未找到 Combat/MainStoryChapter_4.png，向前翻页查找";
  const state={state:"running",preset:{mode:"daily"},message:original};
  const {elements,poll}=await open("",true,true,state);
  const message=elements.get("message"), live=elements.get("live");
  assert.equal(message.textContent,"正在查找目标关卡");
  assert.ok(live.find("技术详情") && live.find(original));
  state.state="failed"; await poll();
  assert.equal(message.textContent,original);
  state.state="running"; state.message=original+"超时，关卡未找到"; await poll();
  assert.equal(message.textContent,state.message);
  state.message="画面中未找到 Combat/Other.png，向前翻页查找"; await poll();
  assert.equal(message.textContent,state.message);
});

test("a refreshed receipt shows stage evidence and copies only permitted settings into a fresh preview", async () => {
  const targets=[{id:target1,stage:"13-20E",kind:"mainline"},{id:target2,stage:"13-15E",kind:"mainline"}];
  const preset={mode:"daily",targets,target:targets[0],count:999,budget:"all",candy:false,closeEmulator:true,storyProgress:true,
    limbo:{enabled:true,manualFrom:5},extra:{mode:"target",target:targets[0],count:3,candy:false}};
  const device={state:"incomplete",finishedAt:"2026-11-26T13:44:21Z",preset,freeCompleted:0,completed:1,
    materialResults:[{...targets[0],completed:1,state:"done",lastStageReading:{availableAP:30,costAP:25,chapter:"13",episode:"20",title:"命运的一截",difficulty:"厄险"}},
      {...targets[1],completed:0,state:"insufficient",lastStageReading:{availableAP:6,costAP:25}}],
    storyProgress:{event:"14101",mode:"explore",storyWins:2,exploreWins:1,storyScenes:3,rewards:1,lastStage:"探索 03"},
    phases:{login:{state:"done"},storyProgress:{state:"done"},freeAnalysis:{state:"unverified"},material:{state:"done"},weeklyTasks:{state:"skipped"}}};
  const {elements,requests,submit} = await open("",true,true,device);
  const get=id=>elements.get(id);
  const contents = item=>[item.textContent||"",...item.children.flatMap(contents)];
  const info=contents(get("live"));
  assert.ok(info.some(x=>x.includes("结束于") && x.includes("21:44")));
  assert.ok(info.some(x=>x.includes("委托目标") && x.includes("13-20") && x.includes("13-15")));
  assert.ok(info.some(x=>x.includes("13-20 命运的一截 厄险") && x.includes("胜利 1 次") && x.includes("未记录掉落")));
  assert.ok(info.some(x=>x.includes("本轮未入场") && !x.includes("掉落")));
  assert.ok(info.includes("免费意志解析结算次数待核对"));
  assert.ok(info.includes("最后完成步骤 · 材料巡回"));
  assert.ok(info.some(x=>x.includes("当期主线") && x.includes("探索胜利 1 场") && x.includes("已确认发奖回执 1 次")));
  assert.ok(info.includes("每周活跃 · 无需操作"));
  assert.equal(get("copy-receipt").hidden,false);
  get("password").value="previous";
  get("copy-receipt").events.click();
  assert.equal(get("incoming").hidden,false);
  assert.equal(get("frequency").textContent,"单次执行");
  assert.equal(get("login-method").value,"session");
  assert.equal(get("password").value,"");
  assert.equal(get("sdk-consent").checked,false);
  assert.ok(requests.every(r=>r.method==="GET"));
  await submit();
  const copied=requests.at(-1).body;
  assert.equal(copied.storyProgress,true);
  assert.equal(copied.budget,"all");
  assert.equal(copied.closeEmulator,true);
  assert.deepEqual(copied.targets,targets);
  assert.deepEqual(copied.limbo,preset.limbo);
  assert.deepEqual(copied.extra,preset.extra);
  assert.equal(copied.password,"");
});

test("active selections remain attached across keyboard material and stage changes", async () => {
  const {elements}=await open("#new");
  const get=id=>elements.get(id);
  get("add-local-material").events.click();
  const picker = i=>get("local-materials").children[i].children[1];
  const material = picker(0).querySelector("[data-material]");
  const stage = picker(0).querySelector("[data-material-stage]");
  const oldPeer=picker(1);
  material.value=material.children.find(o=>o.value!==material.value).value;
  material.events.change();
  assert.strictEqual(material,picker(0).querySelector("[data-material]"));
  assert.strictEqual(stage,picker(0).querySelector("[data-material-stage]"));
  assert.notStrictEqual(oldPeer,picker(1));
  stage.value=stage.children.at(-1).value;
  stage.events.change();
  assert.strictEqual(stage,picker(0).querySelector("[data-material-stage]"));
});

test("edit a paused plan in place, retain its secret or explicitly switch login", async () => {
  const {elements,requests,plans,submit} = await open(encoded(order));
  const get = id => elements.get(id);
  get("login-method").value="password";
  get("account").value="example"; get("password").value="demo";
  await submit();
  const list = get("schedules");
  await list.find("暂停").events.click();
  list.find("编辑计划").events.click();
  assert.equal(get("local-time").value, "12:00");
  assert.equal(get("local-frequency").disabled, true);
  assert.equal(get("local-count").value, "6");
  assert.equal(get("local-limbo").checked, true);
  assert.equal(get("local-from").value, "5");
  const picker = get("local-materials").children[1].children[1];
  const stages = picker.querySelector("[data-material-stage]");
  assert.equal(stages.value, target2);
  stages.value="110804:14-20E"; stages.events.change();
  get("local-time").value="15:35"; get("local-count").value="2";
  const preview = () => get("local-draft").events.submit({preventDefault(){}});
  preview();
  assert.equal(get("login-method").value, "retain");
  assert.equal(get("password").value, "");
  assert.equal(get("saved-login").hidden, false);
  await submit();
  const retained = requests.at(-1).body;
  assert.equal(retained.id, order.id);
  assert.equal(retained.retainCredentials,true);
  assert.equal(retained.time, "15:35");
  assert.equal(retained.preset.count,2);
  assert.equal(retained.preset.targets[1].id,"110804:14-20E");
  for (const field of ["account","password","sdkConsent"]) assert.ok(!(field in retained));
  assert.equal(plans.length,1);
  assert.equal(plans[0].enabled,false);
  list.find("编辑计划").events.click(); preview();
  get("login-method").value="session"; get("login-method").events.change();
  await submit();
  assert.equal(plans[0].loginMethod, "session");
  assert.equal(plans[0].enabled,false);
  assert.ok(!requests.some(r=>r.url==="/api/run"));
});

test("editing special imported plans preserves the original run modes and supplementary stage", async () => {
  for (const run of [
    {mode:"limbo",limbo:{enabled:true,manualFrom:4}},
    {...order.run,extra:{mode:"target",targetId:target2,count:2,candy:false}},
  ]) {
    const {elements,requests,submit} = await open(encoded({...order,run}));
    await submit();
    elements.get("schedules").find("编辑计划").events.click();
    elements.get("local-time").value="17:45";
    elements.get("local-draft").events.submit({preventDefault(){}});
    await submit();
    const b=requests.at(-1).body;
    assert.equal(b.editExisting,true); assert.equal(b.id,order.id); assert.equal(b.preset.mode,run.mode);
    assert.equal(b.time,"17:45"); assert.equal(b.preset.limbo.manualFrom,run.limbo.manualFrom);
    if (run.extra) assert.equal(b.preset.extra.target.id,run.extra.targetId);
  }
});

test("one local editor previews and submits every kind of standalone challenge using existing stamina", async () => {
  for (const [mode,choice] of [["mainline","13-20E"],["target",target2],["current","艰难"],["rerun","意外"]]) {
    const page=await open(), get=id=>page.elements.get(id);
    const select=(id,value)=>{ get(id).value=value; get(id).events.change(); };
    get("new-local-order").events.click();
    select("local-mode","stage");
    select("local-stage-kind",mode);
    select("local-stage-choice",choice);
    get("local-stage-count").value="3";
    assert.equal(get("local-frequency").disabled,true);
    get("local-draft").events.submit({preventDefault(){}});
    assert.equal(get("incoming").hidden,false);
    get("edit-local-order").events.click();
    assert.equal(get("local-stage-choice").value,choice);
    assert.equal(get("local-stage-count").value,"3");
    get("local-draft").events.submit({preventDefault(){}});
    assert.ok(page.requests.every(r=>r.method==="GET"));
    await page.submit();
    const {url,body}=page.requests.at(-1);
    assert.equal(url,"/api/run");
    assert.equal(body.mode,mode);
    assert.equal(body.target?.id ?? body.stage ?? body.difficulty,choice);
    assert.equal(body.count,3); assert.equal(body.candy,false);
    assert.ok(!body.limbo && !body.closeEmulator);
  }
});

test("scheduled daily commissions can add an event, edit its count and remove it",async () => {
  const page=await open(), get=id=>page.elements.get(id);
  const choose=(id,value)=>{ get(id).value=value; get(id).events.change(); };
  const preview=()=>get("local-draft").events.submit({preventDefault(){}});
  get("new-local-order").events.click();
  choose("local-frequency","daily");
  get("local-extra").checked=true; get("local-extra").events.change();
  choose("local-stage-kind","current"); choose("local-stage-choice","意外"); get("local-stage-count").value="4";
  preview(); await page.submit();
  const original=page.requests.find(r=>r.url==="/api/schedules/save").body;
  assert.deepEqual(original.preset.extra,{mode:"current",difficulty:"意外",count:4,candy:false});
  const edit=()=>get("schedules").find("编辑计划").events.click();
  edit();assert.equal(get("local-extra").checked,true);assert.equal(get("local-stage-choice").value,"意外");
  get("local-stage-count").value="2";preview();await page.submit();
  assert.equal(page.plans[0].preset.extra.count,2);
  edit();get("local-extra").checked=false;get("local-extra").events.change();preview();await page.submit();
  assert.equal(page.plans[0].preset.extra,undefined);
});

test("legacy immediate links and malformed target links never auto-run", async () => {
  const legacy = await open("#mode=mainline&stage=13-20E&count=1&candy=0");
  assert.equal(legacy.elements.get("frequency").textContent,"单次执行");
  assert.ok(legacy.requests.every(r=>r.method==="GET"));
  await legacy.submit();
  assert.equal(legacy.requests.at(-1).body.stage,"13-20E");
  assert.equal(legacy.requests.at(-1).url,"/api/run");
  const invalid = await open("#order=%7Bmalformed");
  assert.ok(invalid.elements.get("incoming").hidden);
  assert.ok(!invalid.elements.get("notice").hidden);
  assert.ok(invalid.requests.every(r=>r.method==="GET"));
});
