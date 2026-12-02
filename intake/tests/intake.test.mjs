import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createHash, randomBytes} from "node:crypto";
import {readFileSync} from "node:fs";
import worker from "../dist/server/index.js";

const random = () => randomBytes(32).toString("hex");
const hash = key => createHash("sha256").update(key).digest("hex");
const preset = {targetIds:["110904:13-20E","110804:14-20E"],budget:"count",count:2,limboFrom:null};

function setup(t) {
  const sql=new DatabaseSync(":memory:");
  sql.exec(readFileSync(new URL("../drizzle/0000_intake.sql",import.meta.url),"utf8"));
  sql.exec(readFileSync(new URL("../drizzle/0001_public_orders.sql",import.meta.url),"utf8"));
  const adminKey=random(), auth={headers:{Authorization:"Bearer "+adminKey}};
  t.after(()=>sql.close());
  const db={
    prepare(query) {
      const stmt=sql.prepare(query);
      let args=[];
      return {
        bind(...data) { args=data; return this; },
        run() { return {meta:{changes:stmt.run(...args).changes}}; },
        first() { return stmt.get(...args) || null; },
        all() { return {results:stmt.all(...args)}; }
      };
    },
    async batch(stmts) {
      sql.exec("BEGIN");
      try { for (const s of stmts) s.run(); sql.exec("COMMIT"); }
      catch (e) { sql.exec("ROLLBACK"); throw e; }
    }
  };
  async function call(route,body,options={}) {
    const req=new Request("https://intake.example"+route,{
      method:"POST",headers:{"Content-Type":"application/json",...(options.headers||{})},
      body:JSON.stringify(body)
    });
    const response=await worker.fetch(req,{DB:db,...(options.unconfigured?{}:{INBOX_READ_SHA256:hash(adminKey)})});
    return {status:response.status,data:await response.json()};
  }
  async function invite() {
    const w=random(), r=random(), registered=await call("/api/invites",{writeHash:hash(w),readHash:hash(r)},auth);
    assert.equal(registered.status,201);
    return {w,r};
  }
  return {db,sql,call,invite,auth};
}

test("registration, a single immutable submission and repeatable private delivery",async t=>{
  const {sql,call,invite}=setup(t), {w,r}=await invite();
  assert.equal((await call("/api/pull",{readKey:r})).data.state,"pending");
  assert.equal((await call("/api/check",{invite:w})).data.state,"pending");
  assert.equal((await call("/api/submit",{invite:w,preset})).status,200);
  assert.equal((await call("/api/submit",{invite:w,preset})).status,200);
  assert.equal((await call("/api/submit",{invite:w,preset:{...preset,count:3}})).status,409);
  for(let i=0;i<2;i++) assert.deepEqual((await call("/api/pull",{readKey:r})).data,{state:"submitted",preset});
  assert.deepEqual((await call("/api/check",{invite:w})).data,{state:"submitted"});
  const stored=JSON.stringify(sql.prepare("SELECT * FROM invites").all());
  assert.ok(!stored.includes(w) && !stored.includes(r));
});

test("concurrent different submissions do not overwrite the accepted task",async t=>{
  const {call,invite}=setup(t), {w,r}=await invite();
  const values=[preset,{...preset,count:7}];
  const res=await Promise.all(values.map(p=>call("/api/submit",{invite:w,preset:p})));
  assert.deepEqual(res.map(x=>x.status).sort(),[200,409]);
  assert.deepEqual((await call("/api/pull",{readKey:r})).data.preset,values[res.findIndex(x=>x.status===200)]);
});

test("optional current story progression transfers only after explicit selection",async t=>{
  const {call,invite}=setup(t), {w,r}=await invite();
  for (const value of [false,1,"true",null]) {
    assert.equal((await call("/api/submit",{invite:w,preset:{...preset,storyProgress:value}})).status,400);
  }
  const next={...preset,storyProgress:true};
  assert.equal((await call("/api/submit",{invite:w,preset:next})).status,200);
  assert.deepEqual((await call("/api/pull",{readKey:r})).data.preset,next);
});

test("only exact scoped keys and allowlisted tasks are accepted",async t=>{
  const {call,invite,auth}=setup(t), {w,r}=await invite(), other=await invite();
  for (const p of [{...preset,targetIds:[]},{...preset,targetIds:["123"]},{...preset,targetIds:["110904:13-20E","110904:12-21E"]},
    {...preset,limboFrom:0},{...preset,candy:true},{...preset,password:"not-a-real-credential"},{...preset,count:true},{...preset,budget:"all"},
    {...preset,count:1000},{...preset,limboFrom:"5"}]) {
    assert.equal((await call("/api/submit",{invite:w,preset:p})).status,400);
  }
  assert.equal((await call("/api/submit",{invite:w,preset,notes:"free text"})).status,400);
  assert.equal((await call("/api/invites",{writeHash:w,readHash:w},auth)).status,400);
  assert.equal((await call("/api/submit",{invite:r,preset})).status,410);
  assert.equal((await call("/api/pull",{readKey:w})).data.state,"expired");
  assert.equal((await call("/api/submit",{invite:w,preset},{headers:{origin:"https://other.example"}})).status,403);
  assert.equal((await call("/api/submit",{invite:w,preset:{...preset,budget:"all",count:999,limboFrom:5}})).status,200);
  assert.equal((await call("/api/pull",{readKey:other.r})).data.state,"pending");
});

test("expired keys cannot read or submit and the registration quota bounds live requests",async t=>{
  const {sql,call,invite,auth}=setup(t), {w,r}=await invite();
  sql.prepare("UPDATE invites SET expires_at=0").run();
  assert.equal((await call("/api/pull",{readKey:r})).data.state,"expired");
  assert.equal((await call("/api/submit",{invite:w,preset})).status,410);
  for(let i=0;i<50;i++) await invite();
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM invites").get().n,50);
  assert.equal((await call("/api/invites",{writeHash:hash(random()),readHash:hash(random())},auth)).status,429);
});

test("public applications require local inbox authority for reads and do not register a destination",async t=>{
  const {call,auth}=setup(t), submissionKey=random(), request={submissionKey,preset:{...preset,storyProgress:true}};
  assert.equal((await call("/api/invites",{writeHash:random(),readHash:random()})).status,403);
  assert.equal((await call("/api/public/submit",request,{unconfigured:true})).status,503);
  assert.equal((await call("/api/public/submit",{...request,profile:"anything"})).status,400);
  assert.equal((await call("/api/admin/inbox",{after:0})).status,403);
  assert.equal((await call("/api/admin/inbox",{after:0},{headers:{Authorization:"Bearer "+random()}})).status,403);
  const result=await call("/api/public/submit",request);
  assert.equal(result.status,200);
  assert.match(result.data.reference,/^TZ-[A-F0-9]{12}$/);
  assert.deepEqual((await call("/api/public/submit",request)).data,result.data);
  const colliding=await call("/api/public/submit",{submissionKey,preset});
  assert.equal(colliding.status,409);
  assert.equal(colliding.data.reference,result.data.reference);
  const page=await call("/api/admin/inbox",{after:0},auth);
  assert.equal(page.data.items.length,1);
  const row=page.data.items[0];
  assert.ok(Number.isSafeInteger(row.submittedAt));
  assert.deepEqual(Object.keys(row).sort(),["id","preset","reference","submittedAt"]);
  assert.equal(row.reference,result.data.reference);
  assert.deepEqual(row.preset,request.preset);
  assert.equal(page.data.nextAfter,row.id);
  assert.deepEqual((await call("/api/admin/inbox",{after:row.id},auth)).data,{items:[],nextAfter:row.id,hasMore:false});
});

test("public inbox pagination, submission quota and cursor survive collection of expired rows",async t=>{
  const {call,auth,sql}=setup(t);
  for(let i=0;i<51;i++) {
    assert.equal((await call("/api/public/submit",{submissionKey:random(),preset},{headers:{"CF-Connecting-IP":"synthetic-"+(i%3)}})).status,200);
  }
  const first=await call("/api/admin/inbox",{after:0},auth);
  assert.equal(first.data.nextAfter,50);
  assert.equal(first.data.items.length,50);
  assert.ok(first.data.hasMore);
  assert.equal((await call("/api/admin/inbox",{after:50},auth)).data.items[0].id,51);
  for(let i=0;i<3;i++) assert.equal((await call("/api/public/submit",{submissionKey:random(),preset},{headers:{"CF-Connecting-IP":"synthetic-0"}})).status,200);
  assert.equal((await call("/api/public/submit",{submissionKey:random(),preset},{headers:{"CF-Connecting-IP":"synthetic-0"}})).status,429);
  sql.prepare("UPDATE intake_requests SET submitted_at=0").run();
  assert.equal((await call("/api/admin/inbox",{after:0},auth)).data.items.length,0);
  assert.equal((await call("/api/public/submit",{submissionKey:random(),preset})).status,200);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM intake_requests").get().n,1);
  assert.ok((await call("/api/admin/inbox",{after:51},auth)).data.items[0].id>54);
});

test("management-only reference lookup returns the same reviewed fields and respects retention",async t=>{
  const {call,sql,auth}=setup(t), route="/api/admin/lookup";
  for (const extras of [{},{accountAlias:"维尔汀"}]) {
    const {data:{reference}}=await call("/api/public/submit",{submissionKey:random(),preset,...extras});
    const query={reference};
    assert.equal((await call(route,query)).status,403);
    assert.equal((await call(route,query,{headers:{Authorization:"Bearer "+random()}})).status,403);
    assert.equal((await call(route,{...query,extra:1},auth)).status,400);
    const item=(await call(route,query,auth)).data.item;
    const bulk=(await call("/api/admin/inbox",{after:0},auth)).data.items.find(r=>r.reference===reference);
    assert.deepEqual(item,bulk);assert.deepEqual(item.preset,preset);
    assert.equal(item.accountAlias,extras.accountAlias);
    sql.prepare("UPDATE intake_requests SET submitted_at=0 WHERE reference=?").run(reference);
    assert.deepEqual((await call(route,query,auth)).data,{item:null});
  }
  assert.equal((await call(route,{reference:"invalid"},auth)).status,400);
});

test("public submissions retain the role identifier and first accepted order on retries",async t=>{
  const {call,auth}=setup(t), submissionKey=random();
  const req={submissionKey,preset,accountAlias:"  维尔汀  "};
  const submitted=await call("/api/public/submit",req);
  assert.equal(submitted.status,200);
  assert.deepEqual((await call("/api/public/submit",{...req,accountAlias:"维尔汀"})).data,submitted.data);
  assert.equal((await call("/api/public/submit",{...req,accountAlias:"另一位司辰"})).status,409);
  const {data}=await call("/api/admin/inbox",{after:0},auth);
  assert.equal(data.items[0].accountAlias,"维尔汀");
  assert.deepEqual(data.items[0].preset,preset);
  for (const alias of ["   ","甲".repeat(33),{}, "含\u0001控制符"]) {
    assert.equal((await call("/api/public/submit",{submissionKey:random(),preset,accountAlias:alias})).status,400);
  }
  assert.equal((await call("/api/public/submit",{...req,password:"test-value"})).status,400);
});

test("invitation form serves its own assets and asks solely for task settings",async t=>{
  const {db}=setup(t);
  async function get(path) { return worker.fetch(new Request("https://intake.example"+path),{DB:db}); }
  const page=await get("/");
  assert.equal(page.headers.get("Referrer-Policy"),"no-referrer");
  const html=await page.text();
  assert.ok(!/type="(?:password|email|tel)"/.test(html));
  assert.doesNotMatch(html,/id="account-alias"/);
  assert.match(html,/请把单号发给管理员/);
  assert.match(html,/授权司辰事务所/);
  for(const url of ["/style.css","/intake.js","/materials.json"]) assert.equal((await get(url)).status,200);
  assert.equal((await get("/api/pull?readKey="+random())).status,400);
});
