"use strict";

const fs = require("node:fs");
const {dirname,join} = require("node:path");
const {spawn,execFile} = require("node:child_process");
const {promisify} = require("node:util");
const {createHash,randomBytes,randomUUID} = require("node:crypto");
const {replaceFile,windowsVault} = require("./mumu-schedule.cjs");
const {targets} = require("./assets/materials.js");
const {site,readerName} = require("./intake-site.cjs");
const week = 7*86400000;
const digest = value => createHash("sha256").update(value).digest("hex");
const day = 86400000;
const localDay = ms => new Date(ms+8*3600000).toISOString().slice(0,10);
const adminRoutes=new Set(["admin/inbox","admin/lookup","invites"]);
const allowedRoutes=new Set([...adminRoutes,"pull","submit","check","public/submit"]);
const publicReference=/^TZ-[A-F0-9]{12}$/;

function asDaily(value) {
  if (!value || typeof value !== "object" || !["budget,count,limboFrom,targetIds","budget,count,limboFrom,storyProgress,targetIds"].includes(Object.keys(value).sort().join(",")) ||
      (Object.hasOwn(value,"storyProgress") && value.storyProgress!==true) ||
      !Array.isArray(value.targetIds) || value.targetIds.length < 1 || value.targetIds.length > 3 ||
      !["count","all"].includes(value.budget) || !Number.isInteger(value.count) || value.count < 1 || value.count > 999 ||
      (value.budget === "all" && value.count !== 999) ||
      !(value.limboFrom === null || (Number.isInteger(value.limboFrom) && value.limboFrom >= 1 && value.limboFrom <= 8))) {
    throw new Error("委托设置无效，请号主重新核对。");
  }
  const rows=value.targetIds.map(id=>targets.find(t=>t.id===id && t.kind!=="analysis"));
  if (!rows.every(Boolean) || new Set(rows.map(t=>t.material)).size!==rows.length) throw new Error("材料或关卡未能核实。");
  const chosen=rows.map(({id,kind,stage,title})=>({id,kind,stage,title}));
  return {mode:"daily",target:chosen[0],count:value.count,candy:false,closeEmulator:true,
    targets:chosen,...(value.storyProgress ? {storyProgress:true} : {}),
    ...(value.limboFrom===null ? {} : {limbo:{enabled:true,manualFrom:value.limboFrom}}),budget:value.budget};
}

async function systemPost({route,body,bearer}) {
  const sys=join(process.env.SystemRoot,"System32");
  // Windows installations may configure a system proxy without setting HTTP_PROXY.
  const command="([Net.WebRequest]::GetSystemWebProxy().GetProxy([uri]'"+site+"')).AbsoluteUri";
  const {stdout}=await promisify(execFile)(join(sys,"WindowsPowerShell","v1.0","powershell.exe"),
    ["-NoProfile","-NonInteractive","-Command",command],{timeout:8000,windowsHide:true});
  const proxy=new URL(stdout.trim());
  if (!["http:","https:"].includes(proxy.protocol) || proxy.username || proxy.password) throw new Error("系统代理配置暂不支持。");
  const proxyUrl=proxy.origin===site ? "" : proxy.origin;
  // Keep the administrative credential and the order out of process arguments.
  const quote=value=>'"'+value.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"';
  const config=["url = "+quote(site+"/api/"+route),"proxy = "+quote(proxyUrl),'header = "Content-Type: application/json"',
    ...(bearer?['header = "Authorization: Bearer '+bearer+'"']:[]),"data-binary = "+quote(JSON.stringify(body))].join("\n")+"\n";
  return new Promise((resolve,reject)=>{
    const child=spawn(join(sys,"curl.exe"),["-q","--silent","--proto","=https","--max-time","15","--max-filesize","131072","--write-out","\n%{http_code}","--config","-"],
      {stdio:["pipe","pipe","ignore"],windowsHide:true,timeout:18000});
    let data="";
    child.stdout.setEncoding("utf8").on("data",chunk=>{
      data+=chunk;
      if (data.length>180000) child.kill();
    });
    const fail=()=>reject(new Error("系统 HTTPS 连接未完成，请检查网络后重试。"));
    child.on("error",fail);child.stdin.on("error",fail);
    child.on("close",code=>{
      if (code===0) try {
        const split=data.lastIndexOf("\n"),status=Number(data.slice(split+1));
        resolve({status,body:status>=200 && status<300?JSON.parse(data.slice(0,split)):null});return;
      } catch {}
      fail();
    });
    child.stdin.end(config);
  });
}
async function remote(route,body,bearer) {
  if (!allowedRoutes.has(route) || (bearer && (!adminRoutes.has(route) || !/^[a-f0-9]{64}$/.test(bearer)))) throw new Error("委托站请求无效。");
  if (!site) throw new Error("请先配对自己的附属站。");
  let result;
  if (process.platform==="win32") result=await systemPost({route,body,bearer});
  else {
    const response=await fetch(site+"/api/"+route,{method:"POST",redirect:"error",headers:{"Content-Type":"application/json",...(bearer?{Authorization:"Bearer "+bearer}:{})},
      body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
    result={status:response.status,body:response.ok?await response.json():null};
  }
  if (!(result.status>=200 && result.status<300)) throw new Error("委托站未接受请求（HTTP "+result.status+"）。");
  return result.body;
}
function serviceTerm(id,period,now,previous) {
  if (period==="keep" && previous?.requestId===id) return previous;
  const fromDay=localDay(now), start=new Date(fromDay+"T00:00:00Z");
  let end;
  if (period==="6m") {
    const last=new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+7,0));
    const anniversary=Math.min(start.getUTCDate(),last.getUTCDate());
    end=Date.UTC(last.getUTCFullYear(),last.getUTCMonth(),anniversary)-(start.getUTCDate()<=last.getUTCDate()?day:0);
  } else {
    const days=period==="30d"?30:period;
    if (!Number.isInteger(days) || days<1 || days>366) throw new Error("请选择 30 天、半年或 1 至 366 天的周期。");
    end=start.getTime()+(days-1)*day;
  }
  return {requestId:id,fromDay,untilDay:new Date(end).toISOString().slice(0,10)};
}

function publicCard(item) {
  if (!item || !Number.isSafeInteger(item.id) || item.id<1 || typeof item.reference!=="string" ||
      !publicReference.test(item.reference) || !Number.isSafeInteger(item.submittedAt) || item.submittedAt<1) {
    throw new Error("委托站返回的编号或提交时间无效。");
  }
  asDaily(item.preset);
  if (item.accountAlias!==undefined && (typeof item.accountAlias!=="string" ||
      !item.accountAlias.trim() || [...item.accountAlias].length>32 || /[\p{Cc}\p{Cf}<>]/u.test(item.accountAlias))) {
    throw new Error("委托站返回的游戏角色名或 UID 无效。");
  }
  return {id:item.reference,reference:item.reference,label:item.reference,revision:1,profileId:null,
    state:"received",preset:item.preset,submittedAt:item.submittedAt,
    ...(item.accountAlias ? {accountAlias:item.accountAlias} : {})};
}

class Intake {
  constructor({file,queue,call=remote,vault=windowsVault,clock=Date.now,reader,readerFile=join(dirname(file),readerName)}) {
    Object.assign(this,{file,queue,call,vault,clock,reader,readerFile});
    this.cursor=0;
    this.cards=null;
    this.issuing=false;
    this.problem="";
  }
  load() {
    if (!this.cards) {
      try {
        const data=JSON.parse(fs.readFileSync(this.file,"utf8"));
        if (data.version!==1 || !Array.isArray(data.cards)) throw new Error();
        this.cards=data.cards.map(c=>({revision:1,...c}));
        this.cursor=data.cursor??0;
        if (!Number.isSafeInteger(this.cursor)||this.cursor<0) throw new Error();
      } catch (e) {
        if (e.code!=="ENOENT") throw new Error("本机号主委托记录无法读取。");
        this.cards=[];
      }
    }
    return this.cards;
  }
  save(cards,cursor=this.cursor) {
    fs.mkdirSync(dirname(this.file),{recursive:true});
    const temp=this.file+"."+randomUUID()+".tmp";
    try {
      fs.writeFileSync(temp,JSON.stringify({version:1,cursor,cards}),{flag:"wx",mode:0o600,flush:true});
      replaceFile(temp,this.file);
      this.cards=cards;
      this.cursor=cursor;
    } finally {fs.rmSync(temp,{force:true});}
  }
  update(id,patch) {
    this.save(this.load().map(c=>c.id===id ? {...c,...patch,revision:c.revision+1} : c));
  }
  admin() {
    if (this.reader) return this.reader;
    let cfg;
    try { cfg=JSON.parse(fs.readFileSync(this.readerFile,"utf8")); }
    catch(e) {if(e.code==="ENOENT") return null;throw e;}
    const {reader,site:sealedSite}=this.vault.open(cfg.cipher);
    if (!site || sealedSite!==site || cfg.site!==site) throw new Error("附属站地址与本机加密配对不匹配。");
    if (cfg.version!==1 || typeof reader!=="string" || !/^[a-f0-9]{64}$/.test(reader)) throw new Error("本机收件配对无效。");
    return this.reader=reader;
  }
  profiles() { return this.queue.snapshot().profiles; }
  snapshot() {
    return {site,problem:this.problem,profiles:this.profiles().map(({id,label})=>({id,label})),
      cards:this.load().map(({id,revision,label,reference,accountAlias,profileId,state,expiresAt,submittedAt,preset,message,serviceTerm})=>
        ({id,revision,label,reference,accountAlias,profileId,state,expiresAt,submittedAt,preset,message,serviceTerm,
          ...(serviceTerm ? {serviceExpired:serviceTerm.untilDay<localDay(this.clock())} : {})}))};
  }
  async invite({label="",profileId=null}) {
    if (this.issuing) throw new Error("邀请正在生成。");
    if (typeof label!=="string" || label.length>64 || /[\x00-\x1f]/.test(label)) throw new Error("本机备注无效。");
    const p=profileId ? this.profiles().find(row=>row.id===profileId) : null;
    if (profileId!==null && !p) throw new Error("所选账号档案已不存在。");
    const active=this.load().filter(c=>c.state==="pending");
    if (active.length>=32 || (p && active.some(c=>c.profileId===profileId))) throw new Error("已有待处理邀请，请先处理或取消。");
    this.issuing=true;
    try {
      const write=randomBytes(32).toString("hex"),read=randomBytes(32).toString("hex");
      const key=this.vault.seal({read});
      const admin=this.admin();
      if (!admin) throw new Error("本机尚未配对号主委托站。");
      const result=await this.call("invites",{writeHash:digest(write),readHash:digest(read)},admin);
      if (result.state!=="pending" || !Number.isSafeInteger(result.expiresAt) || result.expiresAt<=this.clock()) throw new Error("未收到有效邀请回执。");
      const card={id:randomUUID(),revision:1,label:label.trim()||p?.label||"新号主委托",profileId,state:"pending",key,
        expiresAt:Math.min(result.expiresAt,this.clock()+week)};
      this.save([...this.load(),card]);
      return {url:site+"/#invite="+write,id:card.id};
    } finally {this.issuing=false;}
  }
  cancel(id,revision) {
    const c=this.load().find(row=>row.id===id);
    if (!c || !["received","pending"].includes(c.state) || c.revision!==revision) throw new Error("委托已变更，请刷新后核对。");
    this.update(id,{state:c.state==="pending"?"cancelled":"rejected",key:null,message:"已结束接收。"});
  }
  apply({id,profileId,revision,preset,period}) {
    const c=this.load().find(row=>row.id===id);
    const p=this.profiles().find(row=>row.id===profileId);
    if (!c || !["received","approved"].includes(c.state) || !p || (c.state==="approved" && profileId!==c.profileId)) throw new Error("请选择待审批委托和有效的本机账号。");
    if (c.revision!==revision) throw new Error("委托已更新，请刷新后再审批。");
    if (p.serviceTerm && p.serviceTerm.requestId!==id && p.serviceTerm.untilDay>=localDay(this.clock())) throw new Error("该账号已有有效委托。");
    const desired=this.queue.validatePreset(asDaily(preset));
    if (!desired) throw new Error("本机无法识别这张委托的关卡。");
    const term=serviceTerm(id,period,this.clock(),c.serviceTerm);
    // Journal the operator's decision before changing the independently persisted queue.
    const decision={profileId,preset,serviceTerm:term};
    this.update(id,{decision});
    try {this.queue.approveService({id:p.id,label:p.label,preset:desired,serviceTerm:term});}
    catch(e) {this.update(id,{decision:null});throw e;}
    this.update(id,{...decision,state:"approved",key:null,decision:null,message:"已批准并加入有效期内的调度。"});
  }
  reconcile() {
    const pending=this.load().filter(c=>c.decision);
    if (!pending.length) return;
    const profiles=this.profiles();
    for (const c of pending) {
      const d=c.decision,p=profiles.find(row=>row.id===d.profileId);
      const expected=this.queue.validatePreset(asDaily(d.preset));
      if (p && p.serviceTerm?.requestId===c.id && p.serviceTerm.fromDay===d.serviceTerm.fromDay && p.serviceTerm.untilDay===d.serviceTerm.untilDay &&
          JSON.stringify(p.preset)===JSON.stringify(expected)) {
        this.update(c.id,{...d,state:"approved",key:null,decision:null,message:"已恢复上次成功的审批结果。"});
      } else this.update(c.id,{decision:null,message:"上次修改未生效，请重新核对。"});
    }
  }
  async refreshOne(id) {
    let c=this.load().find(row=>row.id===id);
    if (c.state==="pending") {
      if (this.clock()>=c.expiresAt) {this.update(id,{state:"expired",key:null});return;}
      const {read}=this.vault.open(c.key);
      const result=await this.call("pull",{readKey:read});
      c=this.load().find(row=>row.id===id);
      if (c.state!=="pending") return;
      if (result.state==="pending") return;
      if (result.state==="expired") {this.update(id,{state:"expired",key:null});return;}
      if (result.state!=="submitted") throw new Error("号主委托回执无效。");
      asDaily(result.preset);
      this.update(id,{state:"received",key:null,preset:result.preset,submittedAt:this.clock()});
    }
  }
  async importReference(value) {
    const reference=typeof value==="string"?value.trim().toUpperCase():"";
    if (!publicReference.test(reference)) throw new Error("请输入附属站生成的完整委托编号，例如 TZ-012345ABCDEF。");
    if (this.load().some(c=>c.id===reference)) return;
    const admin=this.admin();
    if (!admin) throw new Error("本机尚未配对号主委托站。");
    const result=await this.call("admin/lookup",{reference},admin);
    if (result?.item===null) throw new Error("未找到这份委托。请核对编号，公开委托在附属站保留 30 天。");
    const card=publicCard(result?.item);
    if (card.id!==reference) throw new Error("回执中的委托编号不匹配。");
    // Another lookup or the background inbox poll may have saved it during the request.
    const cards=this.load();
    if (!cards.some(c=>c.id===reference)) this.save([...cards,card]);
  }
  async refreshPublic(admin) {
    for (let page=0;page<20;page++) {
      const after=this.cursor;
      const data=await this.call("admin/inbox",{after},admin);
      if (!Array.isArray(data.items) || data.items.length>50 || typeof data.hasMore!=="boolean") throw new Error("公开收件回执无效。");
      const cards=[...this.load()],seen=new Set(cards.map(c=>c.id));
      let last=after;
      for (const item of data.items) {
        const card=publicCard(item);
        if (item.id<=last) throw new Error("委托分页顺序无效。");
        last=item.id;
        if (!seen.has(item.reference)) {
          cards.push(card);
          seen.add(item.reference);
        }
      }
      if (last!==data.nextAfter || (data.hasMore && last===after)) throw new Error("收件分页回执无效。");
      if (last!==after) this.save(cards,last);
      if (!data.hasMore) break;
    }
  }
  refresh() {
    if (this.polling) return this.polling;
    this.polling=(async()=>{
      this.reconcile();
      const active=this.load().filter(c=>c.state==="pending");
      const admin=this.admin();
      let failed=false;
      if (admin) try {await this.refreshPublic(admin);} catch(e) {this.problem=e.message;failed=true;}
      for (const c of active) {
        try {await this.refreshOne(c.id);} catch {this.problem="邀请暂未同步，执行器会自动重试。";failed=true;}
      }
      if (!failed) this.problem=admin?"":"本机尚未配对公开收件。";
    })().finally(()=>{this.polling=null;});
    return this.polling;
  }
  start() {
    const poll=()=>this.refresh().catch(()=>{this.problem="无法读取本机委托记录。";});
    this.timer=setInterval(poll,60000);this.timer.unref();poll();
  }
  stop() {clearInterval(this.timer);}
}
module.exports={Intake,asDaily,remote,serviceTerm};
