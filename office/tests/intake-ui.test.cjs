"use strict";
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const test=require("node:test");
const assert=require("node:assert/strict");

const dist=path.join(__dirname,"../dist");
const html=fs.readFileSync(path.join(dist,"mumu.html"),"utf8");
const script=fs.readFileSync(path.join(dist,"mumu-intake-ui.js"),"utf8");
const settle=()=>new Promise(resolve=>setImmediate(resolve));
class Element {
  constructor(text="") {this.textContent=text;this.value="";this.children=[];this.events={};}
  append(...items) {this.children.push(...items);}
  replaceChildren(...items) {this.children=items;}
  addEventListener(name,fn) {this.events[name]=fn;}
  focus() {}
  find(text) {
    if(this.textContent===text) return this;
    return this.children.map(item=>item.find(text)).find(Boolean);
  }
}
const mat1="110904:13-20E",mat2="110804:14-20E";
const makeCard=(patch={})=>({id:"card",label:"公开委托",reference:"TZ-AAAAAAAAAAAA",revision:1,state:"received",profileId:null,
  preset:{targetIds:[mat1],budget:"count",count:2,limboFrom:null},...patch});
async function page(cards=[makeCard()]) {
  const byId=new Map([...html.matchAll(/ id="([^"]+)"/g)].map(hit=>[hit[1],new Element()]));
  const $=id=>byId.get(id), posts=[];
  const state={profiles:[{id:"P1",label:"档案甲"},{id:"P2",label:"档案乙"}],cards};
  const rows=[{id:mat1,material:"翡翠石板",label:"翡翠石板 13-20"},{id:mat2,material:"金钟灵质瓶",label:"金钟灵质瓶 14-20"}];
  $("intake-panel").open=true;
  const ctx=vm.createContext({$,window:{confirm:()=>true,addEventListener(){}},AbortSignal,
    CommissionPreset:{catalog:rows,normalize:x=>x,forWorker:x=>x},
    TimekeeperPicker:{get:id=>rows.find(r=>r.id===id)},elem:(tag,text)=>new Element(text),
    actionButton:(label,f)=>{const e=new Element(label); e.addEventListener("click",f);return e;},
    Option:class extends Element{constructor(t,v){super(t);this.value=v;}},
    fetch:async (url,options)=>{
      if(options.method==="POST"){
        const body=JSON.parse(options.body);posts.push({url,body});
        if(url==="/api/profiles/save") state.profiles.push({id:"created",label:body.label});
        const c=state.cards.find(row=>row.id===body.id);
        if(c && url.endsWith("apply")) Object.assign(c,{revision:c.revision+1,state:"approved",preset:body.preset,profileId:body.profileId});
        if(c && url.endsWith("cancel")) c.state="rejected";
      }
      return {ok:true,json:async()=>structuredClone(state)};
    }
  });
  const ui=vm.runInContext(script+";TimekeeperIntake",ctx);
  async function sync(){ui.sync(true,"local-test");await settle();}
  await sync();
  return {$,sync,posts,state,save:()=>$("intake-editor").events.submit({preventDefault(){}})};
}

test("review is visible independently of the account queue and receives no automatic approval",async()=>{
  assert.match(html,/<div id="queue-results"[^>]*><\/div>\s*<\/details>\s*<details id="intake-panel"/);
  const {$,sync,posts,state,save}=await page();
  assert.match($("intake-title").textContent,/1 份待审核/);
  $("intake-items").find("审核委托").events.click();
  assert.equal($("intake-approve").disabled,true);
  $("intake-review-profile").value="P2";$("intake-review-profile").events.change();
  $("intake-count").value="7";$("intake-period").value="custom";$("intake-period").events.change();$("intake-days").value="9";
  $("intake-story").checked=true;
  $("intake-add-material").events.click();
  state.cards.push(makeCard({id:"other",label:"第二单"}));await sync();
  assert.equal($("intake-count").value,"7");
  assert.equal($("intake-days").value,"9");
  assert.equal($("intake-review-profile").value,"P2");
  assert.equal(posts.length,0);
  await save();
  assert.deepEqual(posts,[{url:"/api/intake/apply",body:{id:"card",revision:1,profileId:"P2",period:9,
    preset:{targetIds:[mat1,mat2],budget:"count",count:7,limboFrom:null,storyProgress:true}}}]);
  assert.equal($("intake-editor").hidden,true);
});

test("an empty local vault allows an inline save followed by independent approval of the same request",async()=>{
  const {$,state,sync,posts,save}=await page();
  state.profiles=[];await sync();
  $("intake-items").find("审核委托").events.click();
  assert.equal($("intake-review-profile").value,"new");
  assert.equal($("intake-login").hidden,false);
  assert.equal($("intake-approve").disabled,true);
  await $("intake-save-account").events.click();
  assert.equal(posts.length,0);
  $("intake-account").value="fixture-user";$("intake-password").value="fixture-secret";
  $("intake-period").value="6m";
  await $("intake-save-account").events.click();
  assert.deepEqual(posts.map(p=>p.url),["/api/profiles/save"]);
  assert.equal($("intake-password").value,"");
  assert.equal($("intake-review-profile").value,"created");
  assert.equal($("intake-approve").disabled,false);
  assert.equal(state.cards[0].state,"received");
  await save();
  assert.equal(posts[1].body.profileId,"created");
  assert.equal(posts[1].body.period,"6m");
  assert.ok(!JSON.stringify(posts[1]).includes("fixture-secret"));
  assert.equal(state.cards[0].state,"approved");
  assert.doesNotMatch(html,/id="intake-create"/);
});

test("entering an order number only opens the review preview and suggests the sole matching local account",async()=>{
  const reference="TZ-AAAAAAAAAAAA";
  const {$,posts}=await page([makeCard({id:reference,accountAlias:"档案甲"})]);
  const submit=()=>$("intake-import").events.submit({preventDefault(){}});
  $("intake-reference").value="missing";await submit();assert.equal(posts.length,0);
  $("intake-reference").value=" "+reference.toLowerCase()+" ";await submit();
  assert.deepEqual(posts,[{url:"/api/intake/import",body:{reference}}]);
  assert.equal($("intake-editor").hidden,false);assert.match($("intake-editor-alias").textContent,/档案甲/);
  assert.equal($("intake-review-profile").value,"P1");assert.equal($("intake-approve").disabled,false);
});

test("an unrecognized role and conflicting prior approval or profile label leave the account selector empty",async()=>{
  const reference="TZ-AAAAAAAAAAAA";
  for (const alias of ["其他角色","档案甲"]) {
    const cards=[makeCard({id:reference,accountAlias:alias})];
    cards.push(makeCard({id:"prior",reference:"TZ-BBBBBBBBBBBB",accountAlias:"档案甲",state:"approved",profileId:"P2"}));
    const {$,posts}=await page(cards);
    $("intake-reference").value=reference;await $("intake-import").events.submit({preventDefault(){}});
    assert.equal($("intake-review-profile").value,"");assert.equal($("intake-approve").disabled,true);
    assert.equal(posts.length,1);
  }
});

test("an existing distinct role with one approved profile can be reused and a rejected card remains closed",async()=>{
  const reference="TZ-AAAAAAAAAAAA", alias="维尔汀";
  const cards=[makeCard({id:reference,accountAlias:alias}),makeCard({id:"prior",reference:"TZ-BBBBBBBBBBBB",accountAlias:alias,state:"approved",profileId:"P2"})];
  const {$,posts,state,sync}=await page(cards);
  $("intake-reference").value=reference;await $("intake-import").events.submit({preventDefault(){}});
  assert.equal($("intake-review-profile").value,"P2");
  $("intake-back").events.click();
  state.cards[0].state="rejected";await sync();
  await $("intake-import").events.submit({preventDefault(){}});
  assert.equal($("intake-editor").hidden,true);assert.equal($("intake-search").value,reference);
  assert.match($("intake-note").textContent,/已拒绝/);assert.equal(posts.length,2);
});

test("changing approved work retains original service dates and concurrent revisions require a reload",async()=>{
  const term={requestId:"card",fromDay:"2026-11-29",untilDay:"2026-12-28"};
  const {$,state,sync,posts,save}=await page([makeCard({state:"approved",profileId:"P1",serviceTerm:term})]);
  $("intake-items").find("修改已批准委托").events.click();
  assert.equal($("intake-period").value,"keep");
  assert.match($("intake-editor-message").textContent,/2026-12-28/);
  state.cards[0].revision=2;await sync();
  assert.equal($("intake-approve").disabled,true);
  await save();assert.equal(posts.length,0);
  $("intake-reload").events.click();
  $("intake-limbo").checked=true;$("intake-floor").value="5";
  await save();assert.equal(posts[0].body.period,"keep");assert.equal(posts[0].body.revision,2);
  assert.equal(posts[0].body.preset.limboFrom,5);
});

test("declining a request sends only its revision and never launches an account",async()=>{
  const {$,posts}=await page();
  await $("intake-items").find("拒绝委托").events.click();
  assert.deepEqual(posts,[{url:"/api/intake/cancel",body:{id:"card",revision:1}}]);
  assert.ok($("intake-items").find("公开委托 · 已拒绝"));
});
