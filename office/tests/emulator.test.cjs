"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {tmpdir} = require("node:os");
const {join,basename} = require("node:path");
const test = require("node:test");
const {createEmulatorLauncher, createEmulatorCloser} = require("../dist/mumu-emulator.cjs");

test("worker close CLI emits one UTF-8 JSON outcome on an unusable configuration",()=>{
  const script = require.resolve("../dist/mumu-emulator.cjs");
  const result = require("node:child_process").spawnSync(process.execPath,
    [script,"--close-after-order","invalid.exe","wrong-address"],{encoding:"utf8",windowsHide:true});
  assert.equal(result.status,0);
  assert.equal(result.stdout.trim().split(/\r?\n/).length,1);
  assert.equal(JSON.parse(result.stdout).state,"manual");
});

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(join(tmpdir(),"timekeeper-mumu-fixture-"));
  const shell = join(root,"shell"), vms = join(root,"vms"), adb = join(shell,"adb.exe");
  const files = [], dirs = [root];
  async function directory(p) { await fs.mkdir(p); dirs.push(p); }
  async function file(p, data) { await fs.writeFile(p,data); files.push(p); }
  t.after(async () => {
    for (const p of files) await fs.unlink(p);
    for (const p of dirs.reverse()) await fs.rmdir(p);
  });
  await directory(shell); await directory(vms); await file(adb,"");
  async function instance(index, port, xmlPort = port) {
    const name = "MuMu-12.0-" + index, dir = join(vms,name);
    await directory(dir); await directory(join(dir,"configs"));
    await file(join(dir,"configs","vm_config.json"),JSON.stringify({vm:{nat:{port_forward:{adb:{host_port:port}}}}}));
    await file(join(dir,name+".nemu"),'<Machine><Forwarding name="ADB_PORT" proto="1" hostip="127.0.0.1" hostport="' +
      xmlPort + '" guestport="5555"/></Machine>');
  }
  await instance(0,"16400"); await instance(2,"16384",options.xmlPort);
  const calls = [], info = {index:"2",error_code:0,is_android_started:false,is_process_started:false,...options.info};
  const config = {adb,address:"127.0.0.1:16384"};
  const runtime = {
    clock:options.clock || (() => 0),
    signed:async exe => basename(exe) === "MuMuManager.exe" && options.trusted !== false,
    occupied:async () => typeof options.occupied === "function" ? options.occupied() : Boolean(options.occupied),
    wait:async () => {},
    command:async (exe,args) => {
      calls.push([basename(exe),...args]);
      if (args[0] === "info") return JSON.stringify(options.readInfo ? options.readInfo(info) : info);
      if (args.at(-1) === "get-state") return "device";
      if (args[0] === "control") return options.control ? options.control() : '{"error_code":0}';
      assert.fail("unexpected command " + args);
    }
  };
  return {launch:createEmulatorLauncher(config,runtime),close:createEmulatorCloser(config,runtime),calls,instance};
}

test("uses matching stopped instance, coalesces simultaneous launches and waits for boot", async t => {
  const {launch,calls} = await fixture(t);
  const [a,b] = await Promise.all([launch(),launch()]);
  assert.equal(a.state,"starting"); assert.equal(b.instance,2);
  assert.equal((await launch()).state,"starting");
  assert.deepEqual(calls.filter(cmd=>cmd.includes("control")), [["MuMuManager.exe","control","-v","2","launch"]]);
});

const running = {is_process_started:true,is_android_started:true,adb_port:16384,adb_host_ip:"127.0.0.1",
  player_state:"start_finished",pid:1024,headless_pid:1025};
const offline = {index:"2",error_code:0,is_process_started:false,is_android_started:false};

test("an accepted instance launch survives manager IPC loss and incomplete port data through Android readiness",async t=>{
  let n=0,now=0;
  const {calls,launch}=await fixture(t,{clock:()=>now,readInfo:()=>{
    switch (++n) {
      case 1: return offline;
      case 2: throw new Error("IPC temporarily unavailable");
      case 3: return {error_code:12};
      case 4: return {...offline,adb_port:0,adb_host_ip:"0.0.0.0",is_process_started:true};
      case 5: return {...running,index:"2",error_code:0,player_state:"starting_rom"};
      case 6: return offline;
      default: return {...running,index:"2",error_code:0};
    }
  }});
  for (let i=0;i<6;i++) {
    assert.equal((await launch()).state,"starting");
    now+=19000; // Poll through and beyond the former 60-second relaunch window.
  }
  assert.equal(calls.filter(c=>c[0]==="adb.exe").length,0);
  assert.equal((await launch()).state,"online");
  assert.equal(calls.filter(c=>c.includes("launch")).length,1);
});

test("boot handshake refuses explicit identity changes and expires without resending a launch",async t=>{
  for (const delta of [{index:"1"},{adb_port:16385},{adb_host_ip:"10.0.2.2"}]) {
    let n=0,now=0;
    const {calls,launch}=await fixture(t,{clock:()=>now,readInfo:()=>++n===1?offline:{...offline,...running,...delta}});
    assert.equal((await launch()).state,"starting");
    assert.equal((await launch()).state,"manual");
    now=160000;
    assert.equal((await launch()).state,"manual");
    assert.equal(calls.filter(c=>c.includes("launch")).length,1);
    assert.ok(!calls.some(c=>c[0]==="adb.exe"));
  }
});

test("cold boot tolerates the Windows-on Android-off interval and a temporarily unreadable map without any device command",async t=>{
  let n=0, trusted=true;
  const options={readInfo:()=>[offline,
    {...offline,is_process_started:true,is_android_started:false,adb_host_ip:"0.0.0.0",adb_port:-1},
    {...running,index:"2",error_code:0}][n++]};
  Object.defineProperty(options,"trusted",{get:()=>trusted});
  const {launch,calls}=await fixture(t,options);
  assert.equal((await launch()).state,"starting");
  trusted=false;
  assert.equal((await launch()).state,"starting");
  trusted=true;
  assert.equal((await launch()).state,"starting");
  assert.ok(!calls.some(c=>c[0]==="adb.exe"));
  assert.equal((await launch()).state,"online");
  assert.equal(calls.filter(c=>c.includes("launch")).length,1);
});

test("shutdown targets one verified instance and confirms process exit and TCP closure",async t => {
  let reads = 0, portReads = 0;
  const {close,calls} = await fixture(t,{info:running,readInfo:info=>{
    if (++reads <= 2) return info;
    if (reads === 3) throw new Error("transient failure");
    return offline;
  },occupied:() => ++portReads === 1});
  const [a,b] = await Promise.all([close(),close()]);
  assert.equal(a.state,"stopped"); assert.equal(a.instance,2); assert.deepEqual(a,b);
  assert.ok(portReads >= 2);
  assert.equal((await close()).state,"stopped");
  assert.deepEqual(calls.filter(cmd=>cmd.includes("control")),[["MuMuManager.exe","control","-v","2","shutdown"]]);
});

test("uncertain shutdown never repeats the stop command or reports a successful receipt",async t => {
  for (const name of ["timeout","rejected","pid-changed","port-occupied"]) await t.test(name,async t=>{
    let reads = 0;
    const {close,calls} = await fixture(t,{info:running,occupied:name === "port-occupied",
      readInfo:info=>{
        if (++reads === 1) return info;
        if (name === "pid-changed") return {...info,pid:1029};
        return name === "port-occupied" ? offline : info;
      },control:()=>name==="rejected"?'{"error_code":8}':""});
    const result = await close();
    assert.equal(result.state,"manual");
    if (name === "timeout" || name === "rejected") assert.equal((await close()).state,"manual");
    assert.equal(calls.filter(cmd=>cmd.includes("shutdown")).length,1);
  });
});

test("shutdown refuses an unverified or transitioning instance without sending controls",async t=>{
  for (const [name,options] of Object.entries({
    stopped:{},unsigned:{trusted:false},wrongXml:{xmlPort:16385},duplicate:{},
    mismatch:{info:{...running,index:0}},noAdbHost:{info:{...running,adb_host_ip:null}},
    booting:{info:{...running,is_android_started:false}},wrongPort:{info:{...running,adb_port:16385}},
    inconsistent:{info:{...offline,pid:1024}},reusedPort:{occupied:true},
  })) await t.test(name,async t=>{
    const {close,calls,instance} = await fixture(t,options);
    if (name === "duplicate") await instance(4,16384);
    assert.equal((await close()).state,name==="stopped"?"stopped":"manual");
    assert.ok(!calls.some(cmd=>cmd.includes("control")));
  });
});

test("ready and booting instances are left running without launch or game input", async t => {
  for (const android of [true,false]) await t.test(String(android),async t => {
    const {launch,calls} = await fixture(t,{info:{is_process_started:true,is_android_started:android,
      adb_port:16384,adb_host_ip:"127.0.0.1"}});
    assert.equal((await launch()).state,android?"online":"starting");
    assert.deepEqual(calls.map(cmd=>cmd.slice(1)),android?[["info","-v","2"],["-s","127.0.0.1:16384","get-state"]]:[["info","-v","2"]]);
  });
});

test("a manually booting instance is adopted while Android publishes its ADB address", async t => {
  let reads = 0;
  const {launch,calls} = await fixture(t,{readInfo:() => [
    {...offline,is_process_started:true,adb_port:-1,adb_host_ip:"0.0.0.0"},
    offline, // transient manager snapshot, not permission to launch again
    {...running,index:"2",error_code:0},
  ][reads++]});
  assert.equal((await launch()).state,"starting");
  assert.equal((await launch()).state,"starting");
  assert.equal(calls.filter(c=>c[0]==="adb.exe").length,0);
  assert.equal((await launch()).state,"online");
  assert.equal(calls.filter(c=>c.includes("control")).length,0);
});

test("unknown manager, inconsistent ports, conflicting runtime or reused port require manual selection", async t => {
  for (const [name,option] of Object.entries({
    unsigned:{trusted:false}, mismatch:{xmlPort:"5556"}, occupied:{occupied:true}, duplicate:{},
    wrongIndex:{info:{index:"0"}}, wrongPort:{info:{adb_port:17600}}, unknownProcess:{info:{is_process_started:null}},
    stillRunning:{info:{pid:42}}, denyLaunch:{info:{player_state:"starting_rom"}},
  })) await t.test(name,async t => {
    const {launch,instance,calls} = await fixture(t,option);
    if (name === "duplicate") await instance(3,"16384");
    const result = await launch();
    assert.equal(result.state,"manual"); assert.match(result.message,/127\.0\.0\.1:16384/);
    assert.ok(!calls.some(cmd=>cmd.includes("control")));
  });
});
