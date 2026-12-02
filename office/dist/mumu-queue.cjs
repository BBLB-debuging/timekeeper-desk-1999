"use strict";

const fs = require("node:fs");
const { dirname } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { occurrence, dueAt, following, windowsVault, replaceFile } = require("./mumu-schedule.cjs");
const { setTimeout: delay } = require("node:timers/promises");

async function waitForEmulator(launch, wait = delay, clock = Date.now) {
  const deadline = clock() + 150000;
  do {
    const result = await launch();
    if (result.state === "online") return result;
    if (result.state !== "starting") throw new Error(result.message || "未确认 MuMu 已连接。");
    await wait(3000);
  } while (clock() < deadline);
  throw new Error("MuMu 启动超时。请检查实例后再执行。");
}

const emptyPlan = () => ({ ids:[], enabled:false, time:"12:00", eligibleFrom:0, lastRun:null });
const finished = new Set(["done","incomplete","failed","blocked","stopped","interrupted"]);
const validTime = value => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const dayInChina = ms => new Date(ms + 8*3600000).toISOString().slice(0,10);
const validDate = day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day+"T");
function validTerm(term) {
  return term && typeof term.requestId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(term.requestId) &&
    validDate(term.fromDay) && validDate(term.untilDay) && term.fromDay<=term.untilDay;
}
function termReason(term, day) {
  if (!term) return "";
  if (day < term.fromDay) return "服务期从 " + term.fromDay + " 开始，本次跳过。";
  if (day > term.untilDay) return "服务期已于 " + term.untilDay + " 结束，本次跳过。";
  return "";
}

function nextServiceSlot(profile, plan, now) {
  if (!profile.serviceTerm) return null;
  const {fromDay,untilDay} = profile.serviceTerm;
  const today = dayInChina(now);
  if (untilDay < today) return null;
  const first = fromDay > today ? fromDay : today;
  const after = Math.max(profile.serviceApprovedAt || 0,plan.eligibleFrom);
  let at = Date.parse(first+"T"+plan.time+":00+08:00");
  at = Math.max(at, Date.parse(dayInChina(after)+"T"+plan.time+":00+08:00"));
  if (at < after) at += 86400000;
  if (plan.lastRun?.day >= occurrence(plan.time,at).day) at = Math.max(at+86400000,
    Date.parse(plan.lastRun.day+"T04:00:00+08:00")+86400000);
  // If the computer clock was corrected backwards, still use the configured wall time.
  at = occurrence(plan.time,at).at;
  return dayInChina(at)<=untilDay ? {at,day:occurrence(plan.time,at).day} : null;
}

class AccountQueue {
  constructor({ file, busy, wake, execute, validatePreset, sourcePlan = () => null, clock = Date.now, vault = windowsVault }) {
    Object.assign(this,{file,busy,wake,execute,validatePreset,sourcePlan,clock,vault});
    this.active = false;
    this.data = null;
  }

  load() {
    if (this.data) return this.data;
    let data;
    try { data = JSON.parse(fs.readFileSync(this.file,"utf8")); }
    catch (e) {
      if (e.code !== "ENOENT") throw new Error("本机账号队列记录无法读取。");
      data = {version:1,profiles:[],plan:emptyPlan(),run:null};
    }
    if (data.version !== 1 || !Array.isArray(data.profiles) || !data.profiles.every(p =>
        typeof p.id === "string" && typeof p.label === "string" && typeof p.cipher === "string" &&
        p.cipher && this.validatePreset(p.preset) && (p.serviceTerm === undefined || validTerm(p.serviceTerm))) || !Array.isArray(data.plan?.ids) ||
        !validTime(data.plan.time) || typeof data.plan.enabled !== "boolean" || !Number.isFinite(data.plan.eligibleFrom) ||
        (data.run && (!Array.isArray(data.run.items) || !(finished.has(data.run.state) || data.run.state === "running"))))
      throw new Error("账号队列数据格式不正确，请核对本机记录。");
    if (data.run?.state === "running") {
      data.run.state = "interrupted";
      data.run.finishedAt = this.timestamp();
      for (const item of data.run.items.filter(i=>["starting","running"].includes(i.state))) {
        item.state = "interrupted";
        item.receipt = {...item.receipt,state:"interrupted",message:"执行器上次退出，结果待核对，未自动重刷。"};
      }
      this.commit(data);
    } else this.data = data;
    return this.data;
  }

  commit(next) {
    fs.mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      const fd = fs.openSync(temp,"wx",0o600);
      try { fs.writeFileSync(fd,JSON.stringify(next)); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      replaceFile(temp,this.file);
      this.data = next;
    } finally { fs.rmSync(temp,{force:true}); }
  }

  timestamp() { return new Date(this.clock()).toISOString(); }

  snapshot() {
    const {profiles,plan,run,history = []} = this.load();
    const now = this.clock(), today=dayInChina(now);
    const serviceTimes=profiles.map(p=>nextServiceSlot(p,plan,now)?.at).filter(Number.isFinite);
    const serviceNextAt=serviceTimes.length ? new Date(Math.min(...serviceTimes)).toISOString() : null;
    return { profiles:profiles.map(({id,label,preset,sourcePlanId,serviceTerm})=>({id,label,preset,...(sourcePlanId ? {sourcePlanId} : {}),
        ...(serviceTerm ? {serviceTerm:{...serviceTerm},serviceStatus:today<serviceTerm.fromDay ? "upcoming" : today>serviceTerm.untilDay ? "expired" : "active"} : {})})),
      plan:{ids:plan.ids,time:plan.time,enabled:plan.enabled,nextRunAt:following(plan,now),...(serviceNextAt ? {serviceNextAt} : {})},run,history };
  }

  savedLogin(id) {
    const p = this.load().profiles.find(row => row.id === id);
    if (!p) throw new Error("账号档案已不存在。");
    const reason=termReason(p.serviceTerm,dayInChina(this.clock()));
    if (reason) throw new Error(reason);
    return {label:p.label,credentials:this.vault.open(p.cipher)};
  }

  current() {
    if (!this.active) return null;
    const {run,profiles} = this.load();
    const index = run.items.findIndex(item=>["starting","running"].includes(item.state));
    if (index < 0) return null;
    const item = run.items[index];
    return {index:index+1,count:run.items.length,state:item.state,label:item.label,
      preset:profiles.find(p=>p.id===item.id).preset};
  }

  profileLoginVersion(id) {
    const profile=this.load().profiles.find(row=>row.id===id);
    return profile ? createHash("sha256").update(profile.cipher).digest("hex") : null;
  }

  editable() {
    if (this.active) throw new Error("账号队列执行中，请等本轮结束后修改。");
    return this.load();
  }

  importPlan({sourcePlanId,label,preset,cipher}) {
    const data = this.editable();
    if (data.profiles.some(p=>p.sourcePlanId === sourcePlanId)) return;
    const checked = this.validatePreset(preset);
    if (!checked || typeof cipher !== "string" || !cipher || data.profiles.length >= 64)
      throw new Error("无法建立档案，请核对计划内容、登录设置和账号数。");
    const base = label.trim().replace(/[\x00-\x1f]/g," ").slice(0,64).trim() || "日常计划";
    let name = base;
    for (let n=2; data.profiles.some(p=>p.label === name); n++) {
      const suffix = " (" + n + ")";
      name = base.slice(0,64-suffix.length) + suffix;
    }
    const profile = {id:randomUUID(),revision:randomUUID(),label:name,preset:checked,cipher,sourcePlanId};
    this.commit({...data,profiles:[...data.profiles,profile]});
  }

  approveService({id,label,preset,serviceTerm}) {
    if (!validTerm(serviceTerm) || serviceTerm.untilDay < dayInChina(this.clock())) throw new Error("请核对服务起止日期，有效期已结束的申请不能批准。");
    const prior = this.editable().profiles.find(p=>p.id===id);
    if (!prior) throw new Error("请选择已保存的账号档案。");
    if (prior.sourcePlanId && this.sourcePlan(prior.sourcePlanId)?.enabled)
      throw new Error("请先在每日计划暂停该档案的来源计划，再批准服务期。");
    const {requestId,fromDay,untilDay} = serviceTerm;
    const sameWindow=prior.serviceTerm?.requestId===requestId && prior.serviceTerm.fromDay===fromDay && prior.serviceTerm.untilDay===untilDay;
    this.saveProfile({id,label,preset,retainCredentials:true},{serviceTerm:{requestId,fromDay,untilDay},
      serviceApprovedAt:sameWindow ? prior.serviceApprovedAt : this.clock()});
  }

  assertSourcePlanCanEnable(id) {
    const today=dayInChina(this.clock());
    if (this.load().profiles.some(p=>p.sourcePlanId===id && p.serviceTerm?.untilDay>=today))
      throw new Error("此计划的账号已安排限期服务。请在服务结束后启用来源计划。");
  }

  saveProfile({id,label,preset,credentials,retainCredentials = false}, authorizedTerm) {
    const data = this.editable();
    const prior = data.profiles.find(p=>p.id===id);
    const checked = this.validatePreset(preset);
    if ((id !== undefined && !prior) || (!prior && data.profiles.length >= 64) || !checked ||
        typeof label !== "string" || !label.trim() || label.length > 64 ||
        /[\x00-\x1f]/.test(label) || data.profiles.some(p=>p.id!==id && p.label===label.trim()))
      throw new Error("请核对账号档案名称与日常委托，名称需唯一。");
    if (typeof retainCredentials !== "boolean" || (retainCredentials ? (!prior || credentials !== undefined) :
        (!credentials?.account || !credentials.password))) throw new Error("请选择沿用凭据或填写官服账号密码。");
    const profile = {...prior,...authorizedTerm,id:prior?.id || randomUUID(),revision:randomUUID(),label:label.trim(),preset:checked,
      ...(prior?.sourcePlanId ? {sourcePlanId:prior.sourcePlanId} : {}),
      cipher:retainCredentials ? prior.cipher : this.vault.seal(credentials)};
    this.commit({...data,profiles:prior ? data.profiles.map(p=>p.id===id?profile:p) : [...data.profiles,profile]});
  }

  remove(id) {
    const data = this.editable();
    if (!data.profiles.some(p=>p.id===id)) throw new Error("账号档案已不存在。");
    const ids = data.plan.ids.filter(i=>i!==id);
    this.commit({...data,profiles:data.profiles.filter(p=>p.id!==id),plan:{...data.plan,ids,
      enabled:data.plan.enabled && ids.length>0}});
  }

  validateIds(ids, allowEmpty = false) {
    const {profiles} = this.load();
    if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || new Set(ids).size !== ids.length ||
        !ids.every(id=>profiles.some(p=>p.id===id))) throw new Error("请选择已保存且不重复的账号档案。");
  }

  savePlan({ids,time,enabled}) {
    const data = this.editable();
    this.validateIds(ids, !enabled);
    if (!validTime(time) || typeof enabled !== "boolean") throw new Error("请选择有效的北京时间和启用状态。");
    const eligibleFrom = data.plan.enabled && data.plan.time === time ? data.plan.eligibleFrom : this.clock();
    this.commit({...data,plan:{...data.plan,ids:[...ids],time,enabled,eligibleFrom}});
  }

  begin(ids, slot = null) {
    const data = this.editable();
    if (this.busy()) throw new Error("执行器正忙，请等当前委托完成。");
    this.validateIds(ids);
    const run = {id:randomUUID(),source:slot ? "scheduled":"manual",state:"running",startedAt:this.timestamp(),
      items:ids.map(id=>{
        const {label,preset,revision} = data.profiles.find(p=>p.id===id);
        return {id,label,preset,revision,state:"pending"};
      })};
    const plan = slot ? {...data.plan,lastRun:{day:slot.day,state:"running"}} : data.plan;
    const history = data.run ? [data.run,...(data.history || [])].slice(0,20) : data.history || [];
    this.commit({...data,plan,run,history});
    this.dispatch();
  }

  dispatch(onlyIndex = null) {
    this.active = true;
    this.completion = this.drain(onlyIndex).catch(() => {
      // Keep the durable claim. A partially persisted dispatch must never be replayed.
      console.error("账号队列写入失败，已中止。请核对最后一张回执。");
      this.data = null;
    }).finally(()=>{this.active=false;});
  }

  updateItem(index, patch, runState) {
    const data = this.load();
    const items = data.run.items.map((item,i)=>i===index ? {...item,...patch} : item);
    const run = {...data.run,items};
    if (runState) Object.assign(run,{state:runState,finishedAt:this.timestamp()});
    this.commit({...data,run});
  }

  checkpoint(receipt) {
    if (!this.active || !(receipt?.limboProgress || receipt?.phases?.storyProgress || receipt?.phases?.silence)) return;
    const index = this.load().run.items.findIndex(item=>item.state==="running");
    if (index >= 0) this.updateItem(index,{receipt:{...receipt,state:"running"}});
  }

  handleSessionConflict(index, item, receipt) {
    const event = receipt?.sessionConflict;
    if (event?.kind !== "other-device" || receipt.phases?.closeEmulator?.state !== "done") return false;
    const at = Date.parse(event.occurredAt);
    if (!Number.isFinite(at) || at > this.clock() + 5000) return false;
    const previous = item.conflictAttempts || [];
    const recent = previous.filter(r=>Math.abs(at - Date.parse(r.sessionConflict?.occurredAt)) <= 600000);
    const blocked = recent.length >= 1;
    const safe = event.beforeGameplay === true && !receipt.storyProgress && !receipt.phases.storyProgress && receipt.completed === 0 && receipt.freeCompleted === 0 &&
      !receipt.freeUncertainEntry && !receipt.extraCompleted && !receipt.phases.freeAnalysis &&
      !receipt.phases.material && !receipt.phases.limbo && previous.length < 8;
    const note = blocked ? "十分钟内已两次被顶号，本轮跳过该账号。" : safe ?
      "本机实例已关闭。号主交还账号后可在原回执重试。" : "本机实例已关闭。本轮保留已有结算，跳过此账号剩余任务。";
    this.updateItem(index,{state:"incomplete",receipt,conflictMessage:note,
      retryConflictId:!blocked && safe ? randomUUID() : null});
    return true;
  }

  finishConflictBatch() {
    const data = this.load();
    const state = data.run.items.every(item=>["done","skipped"].includes(item.state)) ? "done" : "incomplete";
    const run = {...data.run,state,finishedAt:this.timestamp()};
    const plan = run.source === "scheduled" && data.plan.lastRun ?
      {...data.plan,lastRun:{...data.plan.lastRun,state}} : data.plan;
    this.commit({...data,run,plan});
  }

  retryConflict({runId,id,conflictId,ownerReleased}) {
    const data = this.editable(), run = data.run;
    const index = run?.items.findIndex(item=>item.id===id) ?? -1;
    const item = run?.items[index], profile = data.profiles.find(p=>p.id===id);
    const day = new Date(this.clock()+4*3600000).toISOString().slice(0,10);
    if (this.busy() || ownerReleased !== true || !run || run.id !== runId || run.state !== "incomplete" ||
        !item || !profile || item.revision !== profile.revision || item.state !== "incomplete" ||
        typeof conflictId !== "string" || item.retryConflictId !== conflictId ||
        item.receipt?.analysisDay !== day || item.receipt.sessionConflict?.beforeGameplay !== true ||
        item.receipt.phases?.closeEmulator?.state !== "done" ||
        run.items.some(row=>row.state!=="skipped" && row.receipt?.phases?.closeEmulator?.state !== "done"))
      throw new Error("无法安全继续此账号。请核对号主交还、游戏日、原档案与最新回执。");
    const items = [...run.items];
    items[index] = {...item,state:"pending",retryConflictId:null,conflictMessage:"",
      conflictAttempts:[...(item.conflictAttempts || []),item.receipt]};
    this.commit({...data,run:{...run,items,state:"running",finishedAt:null}});
    this.dispatch(index);
  }

  async drain(onlyIndex = null) {
    const {items} = this.load().run;
    const accounts = new Set();
    for (const [i,item] of items.entries()) {
      if (onlyIndex !== null && i !== onlyIndex) continue;
      const p = this.load().profiles.find(row=>row.id===item.id);
      const run = this.load().run;
      let skip = termReason(p.serviceTerm,dayInChina(this.clock()));
      if (!skip && p.serviceTerm && run.source === "scheduled" && p.sourcePlanId &&
          this.sourcePlan(p.sourcePlanId)?.lastRun?.day === this.load().plan.lastRun.day) skip="来源计划已在本游戏日执行，本次跳过。";
      if (skip) {
        this.updateItem(i,{state:"skipped",receipt:{state:"skipped",message:skip}});
        continue;
      }
      this.updateItem(i,{state:"starting"});
      let receipt, failure = "无法解密本机档案的登录凭据。";
      try {
        const credentials = this.vault.open(p.cipher);
        if (!credentials.account || !credentials.password) throw new Error();
        if (accounts.has(credentials.account)) {
          failure = "本轮已执行同一官服账号，已停止以免重复刷取。";
          throw new Error();
        }
        accounts.add(credentials.account);
        failure = "未能确认 MuMu 实例就绪。";
        let online;
        try { online = await this.wake(); }
        catch (e) { failure = e.message || failure; throw e; }
        this.updateItem(i,{state:"running"});
        failure = "本机委托未正常结束，请核对本号状态。";
        receipt = await this.execute(p.preset,credentials,online);
      } catch {
        receipt = {state:"failed",message:failure};
      }
      if (this.handleSessionConflict(i,item,receipt)) continue;
      // Keep the next account out of an unverified game session.
      const complete = receipt?.state==="done" && receipt.phases?.login?.state==="done" &&
        receipt.phases?.logout?.state==="done" && receipt.phases?.closeEmulator?.state==="done";
      if (!complete && receipt?.state==="done") receipt = {...receipt,state:"incomplete",message:"账号登录、退出或关机回执不完整。"};
      if (!finished.has(receipt?.state)) receipt = {state:"failed",message:"未收到可核实的本号回执。"};
      this.updateItem(i,{state:receipt.state,receipt},!complete ? "incomplete" : null);
      if (!complete) return;
    }
    this.finishConflictBatch();
  }

  tick() {
    if (this.active || this.busy()) return;
    const {plan,profiles} = this.load();
    const now = this.clock();
    const regularSlot = plan.enabled && dueAt(plan,now);
    const services=profiles.map(p=>({id:p.id,slot:nextServiceSlot(p,plan,now)})).filter(p=>p.slot && p.slot.at<=now);
    const dueServices=new Set(services.map(p=>p.id));
    const regularIds=regularSlot && regularSlot.at<=now ? plan.ids.filter(id=>{
      const term=profiles.find(p=>p.id===id)?.serviceTerm;
      return !term || dueServices.has(id) || termReason(term,dayInChina(now));
    }) : [];
    const ids=[...new Set([...regularIds,...services.map(p=>p.id)])];
    if (ids.length && ids.some(id=>!termReason(profiles.find(p=>p.id===id).serviceTerm,dayInChina(now))))
      this.begin(ids,services[0]?.slot || regularSlot);
  }

  start() {
    const poll = () => { try { this.tick(); } catch { console.error("无法检查本机账号队列。"); } };
    this.timer = setInterval(poll,15000);
    this.timer.unref();
    poll();
  }
  stop() { clearInterval(this.timer); }
}

module.exports = {AccountQueue,waitForEmulator};
