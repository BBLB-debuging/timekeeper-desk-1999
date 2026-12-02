"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");

const dist = path.join(__dirname, "../dist");
const html = fs.readFileSync(path.join(dist,"index.html"),"utf8");
const client = fs.readFileSync(path.join(dist,"assets/app.js"),"utf8");
const record = {id:"TK-0123456789ABCDEF", name:"以前的材料计划", server:"国服官服", alias:"号一",
  frequency:"daily", time:"12:00", tasks:[{id:"farmMaterial",detail:"翡翠石板 13-20",done:true}],
  notes:"<img src=x>", updatedAt:"2026-11-26T01:00:00.000Z",
  runs:[{mode:"daily",targetIds:["legacy-id"],count:2,budget:"count",candy:false}]};

function openPortal(initialValue,hash) {
  const nodes = new Map();
  const events = {};
  const downloads = [];
  let blob;
  let storage = initialValue;
  class Element {
    constructor() { this.children = []; this.open = false; }
    set id(value) { this._id = value; nodes.set(value,this); }
    get id() { return this._id; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    scrollIntoView() { this.scrolled = true; }
    addEventListener(type,handler) { this[type] = handler; }
    click() { downloads.push(this.download); }
    remove() {}
  }
  for (const id of ["orders","archive-orders","archive-title"]) new Element().id = id;
  const body = new Element();
  vm.runInNewContext(client,{
    location:{hash}, localStorage:{getItem(key) {
      assert.equal(key,"timekeeper-office:orders:v1"); return storage;
    }},
    window:{addEventListener(type,handler){events[type] = handler;}},
    document:{getElementById:id=>nodes.get(id), createElement:()=>new Element(), body},
    URL:{createObjectURL(file){blob=file;return "blob:test";},revokeObjectURL() {}}, Blob,
    setTimeout:fn=>fn(),
  });
  return {nodes,events,downloads,readExport:()=>blob.text(),replaceRecords(value){storage=value;events.storage({key:null});}};
}

test("the old configure bookmark lands on one local workbench entry without a second form",()=>{
  assert.match(html,/id="configure"/);
  assert.match(html,/id="open-console" href="http:\/\/127\.0\.0\.1:4799\/"/);
  assert.doesNotMatch(html,/<form\b|<input\b/);
  assert.match(html,/href="\.\/mumu-setup\.html"/);
});

test("old browser orders are read-only and export all their saved fields in the original format",async()=>{
  const page=openPortal(JSON.stringify([record]),"#orders/"+record.id);
  const section=page.nodes.get("orders"),details=page.nodes.get("record-"+record.id);
  assert.equal(section.hidden,false);
  assert.equal(section.open,true);
  assert.ok(details.open && details.scrolled);
  const contents=details.children[1].children;
  assert.match(contents[1].children[0].textContent,/已勾选.*翡翠石板/);
  assert.equal(contents[2].textContent,record.notes);
  contents.at(-1).click();
  assert.deepEqual(page.downloads,[record.id+".json"]);
  assert.deepEqual(JSON.parse(await page.readExport()),{schema:1,order:record});
  page.replaceRecords("[]");
  assert.equal(section.hidden,true);
});

test("visitors without old local records only see the workbench entry",()=>{
  for (const empty of [null,"invalid","[]"]) {
    const page=openPortal(empty,"#orders");
    assert.equal(page.nodes.get("orders").hidden,true);
    assert.equal(page.nodes.get("archive-orders").children.length,0);
  }
});
