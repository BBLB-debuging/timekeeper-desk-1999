// EMBED SITE ASSETS
const materials = new Map(catalog.map(({id,material}) => [id,material]));
const keyFormat = /^[0-9a-f]{64}$/;
const day = 86400000;
const bodyLimit = 2048;
const encoder = new TextEncoder();
const headers = {
  "Cache-Control":"no-store",
  "Referrer-Policy":"no-referrer",
  "X-Content-Type-Options":"nosniff",
  "Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const json = (data,status=200) => new Response(JSON.stringify(data),{status,headers:{...headers,"Content-Type":"application/json;charset=utf-8"}});
const bad = () => json({error:"委托格式无效，请核对所选关卡与次数。"},400);
const expired = () => json({state:"expired"});
const keys = (obj,...names) => obj != null && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === names.length && names.every(key=>Object.hasOwn(obj,key));
const validKey = value => typeof value === "string" && keyFormat.test(value);
async function hash(value) {
  const digest = await crypto.subtle.digest("SHA-256",encoder.encode(value));
  return Array.from(new Uint8Array(digest),n => n.toString(16).padStart(2,"0")).join("");
}
async function manager(req,env) {
  const bearer=req.headers.get("Authorization") || "";
  const key=bearer.startsWith("Bearer ") ? bearer.slice(7) : "";
  if (!validKey(key) || !validKey(env.INBOX_READ_SHA256)) return false;
  const actual=await hash(key);
  let difference=0;
  for (let i=0;i<actual.length;i++) difference|=actual.charCodeAt(i)^env.INBOX_READ_SHA256.charCodeAt(i);
  return difference===0;
}
function dailyIssuer(req,now) {
  return hash(Math.floor(now/day) + ":" + (req.headers.get("CF-Connecting-IP") || "local"));
}
function presetOf(value) {
  const fields=["targetIds","budget","count","limboFrom"];
  if (!keys(value,...fields) && !(keys(value,...fields,"storyProgress") && value.storyProgress===true)) return null;
  const {targetIds,budget,count,limboFrom}=value;
  if (!Array.isArray(targetIds) || targetIds.length < 1 || targetIds.length > 3 ||
      !targetIds.every(id=>materials.has(id)) || new Set(targetIds.map(id=>materials.get(id))).size !== targetIds.length) return null;
  if (!Number.isInteger(count) || count < 1 || count > 999 || !["count","all"].includes(budget) ||
      (budget==="all" && count!==999)) return null;
  if (limboFrom!==null && (!Number.isInteger(limboFrom) || limboFrom<1 || limboFrom>8)) return null;
  return value.storyProgress===true ? {targetIds,budget,count,limboFrom,storyProgress:true} : {targetIds,budget,count,limboFrom};
}
async function readBody(req) {
  if (Number(req.headers.get("content-length"))>bodyLimit) return null;
  const stream=req.body?.getReader();
  if (!stream) return null;
  const buf=new Uint8Array(bodyLimit);
  let n=0;
  try {
    while (true) {
      const {value,done}=await stream.read();
      if (done) break;
      if (n+value.length>bodyLimit) { await stream.cancel(); return null; }
      buf.set(value,n); n+=value.length;
    }
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(buf.subarray(0,n)));
  } catch { return null; }
}
async function register(db, data, req, now) {
  if (!keys(data,"writeHash","readHash") || !validKey(data.writeHash) || !validKey(data.readHash) ||
      data.writeHash===data.readHash) return bad();
  const {writeHash,readHash}=data;
  // The edge supplies the IP. Only its daily digest is retained for the invite quota.
  const issuer=await dailyIssuer(req,now);
  const expiresAt=now+7*day;
  await db.batch([
    db.prepare("DELETE FROM invites WHERE expires_at <= ?").bind(now),
    db.prepare("INSERT OR IGNORE INTO invites(write_hash,read_hash,issuer,created_at,expires_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM invites) < 4096 AND (SELECT COUNT(*) FROM invites WHERE issuer=? AND created_at>?) < 50")
      .bind(writeHash,readHash,issuer,now,expiresAt,issuer,now-day),
  ]);
  const prior=await db.prepare("SELECT read_hash,expires_at FROM invites WHERE write_hash=?").bind(writeHash).first();
  if (prior?.read_hash===readHash) return json({state:"pending",expiresAt:prior.expires_at},201);
  if (prior) return json({error:"邀请重复，请重新生成。"},409);
  return json({error:"邀请暂时无法建立，请稍后重试。"},429);
}
async function submit(db, data, now) {
  if (!keys(data,"invite","preset") || !validKey(data.invite)) return bad();
  const normalized=presetOf(data.preset);
  if (!normalized) return bad();
  const code=await hash(data.invite), encoded=JSON.stringify(normalized);
  const result=await db.prepare("UPDATE invites SET preset=? WHERE write_hash=? AND preset IS NULL AND expires_at>?").bind(encoded,code,now).run();
  if (result.meta.changes===1) return json({state:"submitted"});
  const row=await db.prepare("SELECT preset FROM invites WHERE write_hash=? AND expires_at>?").bind(code,now).first();
  if (!row) return json({state:"expired",error:"邀请已过期或无效。"},410);
  if (row.preset===encoded) return json({state:"submitted"});
  return json({state:"submitted",error:"这份邀请已提交。修改任务请联系委托管理员重新发出邀请。"},409);
}
const retention=30*day;
function publicOrderFields(encoded) {
  const stored=JSON.parse(encoded);
  return Object.hasOwn(stored,"preset") ? {preset:stored.preset,accountAlias:stored.accountAlias} : {preset:stored};
}
async function publicOrder(db,data,req,now) {
  const includesAlias=keys(data,"submissionKey","preset","accountAlias");
  if ((!includesAlias && !keys(data,"submissionKey","preset")) || !validKey(data.submissionKey)) return bad();
  const normalized=presetOf(data.preset);
  if (!normalized) return bad();
  const alias=typeof data.accountAlias==="string" ? data.accountAlias.trim().normalize("NFC") : "";
  if (includesAlias && (!alias || [...alias].length>32 || /[\p{Cc}\p{Cf}<>]/u.test(alias)))
    return json({error:"请填写游戏内角色名或 UID，最多 32 个字符。"},400);
  const keyHash=await hash(data.submissionKey);
  const encoded=JSON.stringify(includesAlias ? {preset:normalized,accountAlias:alias} : normalized);
  const reference="TZ-"+crypto.randomUUID().replaceAll("-","").slice(0,12).toUpperCase();
  const issuer=await dailyIssuer(req,now);
  // The INSERT enforces all quotas atomically. A client can retry the same key
  // at capacity or after a lost reply; the first accepted payload wins.
  await db.batch([
    db.prepare("DELETE FROM intake_requests WHERE submitted_at<=?").bind(now-retention),
    db.prepare("INSERT OR IGNORE INTO intake_requests(key_hash,reference,issuer,submitted_at,preset) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM intake_requests)<4096 AND (SELECT COUNT(*) FROM intake_requests WHERE submitted_at>?)<300 AND (SELECT COUNT(*) FROM intake_requests WHERE issuer=? AND submitted_at>?)<20")
      .bind(keyHash,reference,issuer,now,encoded,now-3600000,issuer,now-day)
  ]);
  const row=await db.prepare("SELECT reference,preset FROM intake_requests WHERE key_hash=?").bind(keyHash).first();
  if (!row) return json({error:"收件额度已满，请稍后再提交。"},429);
  return row.preset===encoded ? json({state:"submitted",reference:row.reference}) :
    json({state:"submitted",reference:row.reference,error:"此前的委托已送审，保留首次提交的设置。"},409);
}
async function inbox(db,data,now) {
  if (!keys(data,"after") || !Number.isSafeInteger(data.after) || data.after<0) return bad();
  const {results}=await db.prepare("SELECT id,reference,submitted_at,preset FROM intake_requests WHERE id>? AND submitted_at>? ORDER BY id LIMIT 51")
    .bind(data.after,now-retention).all();
  const items=results.slice(0,50).map(inboxItem);
  return json({items,nextAfter:items.at(-1)?.id ?? data.after,hasMore:results.length>50});
}
function inboxItem(row) {
  return {id:row.id,reference:row.reference,submittedAt:row.submitted_at,...publicOrderFields(row.preset)};
}
async function lookup(db,data,now) {
  if (!keys(data,"reference") || typeof data.reference!=="string" || !/^TZ-[0-9A-F]{12}$/.test(data.reference)) return bad();
  const row=await db.prepare("SELECT id,reference,submitted_at,preset FROM intake_requests WHERE reference=? AND submitted_at>?")
    .bind(data.reference,now-retention).first();
  return json({item:row?inboxItem(row):null});
}
async function api(path, req, env) {
  if (req.method!=="POST") return json({error:"请使用 POST。"},405);
  const origin=req.headers.get("origin");
  if (origin && origin!==new URL(req.url).origin) return json({error:"来源无效。"},403);
  if (req.headers.get("content-type")?.split(";")[0].trim()!=="application/json") return bad();
  if (!validKey(env.INBOX_READ_SHA256) && path==="/api/public/submit")
    return json({error:"公开收件尚未开启，请稍后再提交。"},503);
  if (["/api/invites","/api/admin/inbox","/api/admin/lookup"].includes(path) && !await manager(req,env))
    return json({error:"需要工作台授权。"},403);
  const data=await readBody(req);
  if (!data) return bad();
  const now=Date.now(), db=env.DB;
  if (path==="/api/invites") return register(db,data,req,now);
  if (path==="/api/public/submit") return publicOrder(db,data,req,now);
  if (path==="/api/admin/inbox") return inbox(db,data,now);
  if (path==="/api/admin/lookup") return lookup(db,data,now);
  if (path==="/api/submit") return submit(db,data,now);
  const read=path==="/api/pull", field=read?"readKey":"invite";
  if (!keys(data,field) || !validKey(data[field])) return bad();
  const col=read?"read_hash":"write_hash";
  const row=await db.prepare("SELECT preset FROM invites WHERE "+col+"=? AND expires_at>?").bind(await hash(data[field]),now).first();
  if (!row) return expired();
  if (!row.preset) return json({state:"pending"});
  return json(read ? {state:"submitted",preset:JSON.parse(row.preset)} : {state:"submitted"});
}
export default {
  async fetch(req,env) {
    const url=new URL(req.url), path=url.pathname;
    try {
      if (url.search) return json({error:"地址格式无效。"},400);
      if (["/api/invites","/api/submit","/api/pull","/api/check","/api/public/submit","/api/admin/inbox","/api/admin/lookup"].includes(path)) return await api(path,req,env);
      if (req.method!=="GET" && req.method!=="HEAD") return json({error:"请求方式无效。"},405);
      const assets={"/":[page,"text/html;charset=utf-8"],"/style.css":[css,"text/css;charset=utf-8"],
        "/intake.js":[client,"text/javascript;charset=utf-8"],"/materials.json":[JSON.stringify(catalog),"application/json;charset=utf-8"]};
      if (!Object.hasOwn(assets,path)) return json({error:"找不到页面。"},404);
      const [body,type]=assets[path];
      return new Response(req.method==="HEAD"?null:body,{headers:{...headers,"Content-Type":type}});
    } catch {return json({error:"暂时无法读取委托，请稍后重试。"},503);}
  },
};
