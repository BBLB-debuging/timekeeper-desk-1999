"use strict";

const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const { existsSync, readFileSync } = fs;
const http = require("node:http");
const { dirname, join, resolve } = require("node:path");
const { createInterface } = require("node:readline");
const mainlineStages = require("./assets/stages.js");
const materials = require("./assets/materials.js");
const { Scheduler } = require("./mumu-schedule.cjs");
const { manageStartup } = require("./mumu-startup.cjs");
const { createEmulatorLauncher } = require("./mumu-emulator.cjs");
const { AccountQueue, waitForEmulator } = require("./mumu-queue.cjs");
const { Intake } = require("./mumu-intake.cjs");

const [folder, adbInput, address = "127.0.0.1:16384"] = process.argv.slice(2);
if (!folder || !adbInput || !/^127\.0\.0\.1:\d{1,5}$/.test(address) || Number(address.split(":")[1]) > 65535) {
  console.error('用法：node mumu-runner.cjs "M9A CLI 目录" "MuMu 的 adb.exe 路径" [127.0.0.1:16384]');
  process.exit(1);
}
const root = resolve(folder);
const adb = resolve(adbInput);
const python = join(root, "python", "python.exe");
for (const file of [adb, python, join(root, "interface.json"), join(root, "agent", "main.py")]) {
  if (existsSync(file)) continue;
  console.error("缺少必需文件：" + file);
  process.exit(1);
}

const port = 4799;
const host = "127.0.0.1:" + port;
const origin = "http://" + host;
const token = randomBytes(24).toString("hex");
const routes = {
  "/": ["mumu.html", "text/html; charset=utf-8"],
  "/mumu.js": ["mumu.js", "text/javascript; charset=utf-8"],
  "/mumu-queue.js": ["mumu-queue.js", "text/javascript; charset=utf-8"],
  "/mumu-intake-ui.js": ["mumu-intake-ui.js", "text/javascript; charset=utf-8"],
  "/assets/style.css": ["assets/style.css", "text/css; charset=utf-8"],
  "/assets/stages.js": ["assets/stages.js", "text/javascript; charset=utf-8"],
  "/assets/materials.js": ["assets/materials.js", "text/javascript; charset=utf-8"],
  "/assets/material-picker.js": ["assets/material-picker.js", "text/javascript; charset=utf-8"],
  "/assets/commission.js": ["assets/commission.js", "text/javascript; charset=utf-8"],
  "/assets/mumu.css": ["assets/mumu.css", "text/css; charset=utf-8"],
  "/mumu-setup.html": ["mumu-setup.html", "text/html; charset=utf-8"],
  "/mumu-runner.zip": ["mumu-runner.zip", "application/zip"],
  "/mumu-autostart-ui.js": ["mumu-autostart-ui.js", "text/javascript; charset=utf-8"],
};
const phases = new Set(["startEmulator","login","storyProgress","freeAnalysis","material","wilderness","limbo","extra","tasks","dailyTasks","weeklyTasks","dreamWeekly","revelry","jukebox","focus","mailbox","logout","closeEmulator"]);
const phaseStates = new Set(["pending", "running", "done", "skipped", "unverified", "failed", "manual"]);
const limboReasons = new Set(["inspecting","victory","complete","manual","locked","defeat","team","pending","unknown",
  "reset_check","reset_pending","reset","entering","battling"]);
const active = new Set(["checking", "starting", "running", "stopping", "closing"]);
const terminal = new Set(["done", "incomplete", "blocked", "failed", "stopped"]);
const materialStates = new Set(["ready", "running", "done", "insufficient", "locked", "unverified"]);
let status = { state: "idle", message: "等待读取 MuMu 连接状态。", completed: 0 };
let worker;
let manualWake;
const scheduledModes = new Set(["daily", "limbo", "silence"]);
const loginModes = new Set([...scheduledModes,"chapterOne","lucidscape"]);
phases.add("chapterOne");
phases.add("silence");
phases.add("silenceReturn");
phases.add("lucidscape");
phases.add("lucidRewards");
for (let i=1;i<=4;i++) for (const key of [`lucid${i}`,`lucid${i}h1`,`lucid${i}h2`]) phases.add(key);
phases.add("exploration");
const explorationStages = [1,5,6,7,9,13,14,15,16,18];
const scheduler = new Scheduler({ busy: () => Boolean(worker || manualWake || queue.active),
  canEnable:id=>queue.assertSourcePlanCanEnable(id), launch(preset, credentials, resume) {
  const checked = normalizePreset(preset);
  const login = credentialsFor({ ...credentials, mode: checked?.mode });
  if (!checked || !scheduledModes.has(checked.mode) || checked.limbo?.testFloor !== undefined || !login) throw new Error("定时预设或登录方式无效。");
  const run = { ...checked, scheduled: true, keepSession: !login.account };
  if (resume) run.resume = resume;
  launch(run, login, true);
} });
const receiptFile = join(dirname(scheduler.file), "last-manual-v1.json");
const emulatorPreferences = join(dirname(scheduler.file), "emulator-v1.json");
const launchEmulator = createEmulatorLauncher({adb,address});
const queue = new AccountQueue({
  file:join(dirname(scheduler.file),"accounts-queue-v1.json"),
  busy:()=>Boolean(worker || manualWake || scheduler.active),
  sourcePlan:id=>scheduler.list().find(p=>p.id===id),
  validatePreset(value) {
    const checked = normalizePreset(value);
    return checked?.mode === "daily" ? {...checked,closeEmulator:true} : null;
  },
  wake:()=>waitForEmulator(startConfiguredEmulator),
  execute:(preset,credentials,ready)=>new Promise(resolveReceipt=>{
    const login = credentialsFor({...credentials,mode:"daily"});
    if (!login?.account) throw new Error("账号档案登录方式无效。");
    launch({...preset,scheduled:true,keepSession:false},login,false,resolveReceipt,ready);
  }),
});
const intake = new Intake({file:join(dirname(scheduler.file),"intake-v1.json"),queue});
let emulatorLaunch;
function startConfiguredEmulator() {
  if (!emulatorLaunch) emulatorLaunch = Promise.resolve().then(launchEmulator).finally(() => { emulatorLaunch = null; });
  return emulatorLaunch;
}
function readWakePreference() {
  try { return JSON.parse(readFileSync(emulatorPreferences, "utf8")).launchWhenDue === true; }
  catch (error) { if (error.code === "ENOENT") return false; throw new Error("无法读取模拟器启动设置。"); }
}
function saveWakePreference(launchWhenDue) {
  fs.mkdirSync(dirname(emulatorPreferences), {recursive:true});
  const temp = emulatorPreferences + "." + randomBytes(12).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify({launchWhenDue}), {flag:"wx",mode:0o600});
    fs.renameSync(temp,emulatorPreferences);
  } finally { fs.rmSync(temp,{force:true}); }
}
try {
  const saved = publicReceipt(JSON.parse(readFileSync(receiptFile, "utf8")));
  if (!saved) throw new Error("Invalid receipt");
  status = saved;
} catch (error) {
  if (error.code !== "ENOENT") status.message = "上一次手动委托的回执无法读取。";
}

function send(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function body(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8192) throw new Error("预设过大。");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function catalogTarget(target) {
  const row = materials.targets.find(r => r.kind === target?.kind && r.stage === target?.stage &&
    (target.id === undefined || r.id === target.id));
  return row && { id: row.id, kind: row.kind, stage: row.stage, title: row.title };
}

function normalizePreset(value) {
  if (value?.silence !== undefined && (typeof value.silence !== "boolean" || value.mode !== "daily")) return null;
  if (value?.storyProgress !== undefined && (typeof value.storyProgress !== "boolean" || (value.storyProgress && value.mode !== "daily"))) return null;
  if (value?.closeEmulator !== undefined && (typeof value.closeEmulator !== "boolean" ||
      (value.closeEmulator && !loginModes.has(value.mode)))) return null;
  const config = value?.limbo;
  const limbo = config?.enabled === true && Number.isInteger(config.manualFrom) &&
    config.manualFrom >= 1 && config.manualFrom <= 8 ? { enabled: true, manualFrom: config.manualFrom } : null;
  if (config && (!limbo || !["daily","limbo"].includes(value.mode))) return null;
  if (value?.mode === "silence") {
      if (value.candy !== false || value.count !== undefined || value.limbo || value.extra || value.target || value.targets || value.targetId || value.targetIds || value.stage || value.reviewStage) return null;
      return {mode:"silence", candy:false, ...(value.closeEmulator ? {closeEmulator:true} : {})};
    }
  if (value?.mode === "lucidscape") {
    if (value.candy!==false || value.scheduled || value.closeEmulator || value.count || value.target || value.targets || value.extra || value.limbo) return null;
    return {mode:"lucidscape",candy:false};
  }
  if (value?.mode === "exploration") {
    if (value.candy !== false || value.target || value.targets || value.targetId || value.targetIds ||
        value.extra || value.scheduled || value.count || value.stage || value.difficulty || value.closeEmulator) return null;
    if (Object.hasOwn(value,"reviewStage") && !explorationStages.includes(value.reviewStage)) return null;
    return {mode:"exploration",candy:false,...(value.reviewStage ? {reviewStage:value.reviewStage} : {})};
  }
  if (value?.mode === "chapterOne") {
    if (value.candy !== false || value.target || value.targets || value.extra || value.scheduled) return null;
    return {mode:"chapterOne",candy:false,...(value.closeEmulator ? {closeEmulator:true} : {})};
  }
  if (config?.testFloor !== undefined) {
    const floor = config.testFloor;
    if (value.mode !== "limbo" || !Number.isInteger(floor) || floor < 1 || floor >= limbo.manualFrom ||
        value.scheduled || value.resume) return null;
    limbo.testFloor = floor;
  }
  if (value?.mode === "limbo") {
    if (!limbo || (value.candy !== undefined && value.candy !== false)) return null;
    return value.closeEmulator ? { mode:"limbo", limbo, candy:false, closeEmulator:true } : { mode:"limbo", limbo, candy:false };
  }
  if (!value ||
      typeof value.candy !== "boolean" || !Number.isInteger(value.count) ||
      value.count < 1 || value.count > 999) return null;
  if (["daily", "target"].includes(value.mode)) {
    const target = catalogTarget(value.target || value.targets?.[0]);
    if (!target || value.candy || (target.kind === "analysis" &&
        (value.count > 2 || (value.mode === "daily" && value.count !== 2)))) return null;
    const preset = { mode: value.mode, target, count: value.count, candy: false };
    if (value.mode === "daily") {
      if (value.closeEmulator) preset.closeEmulator = true;
      if (value.storyProgress) preset.storyProgress = true;
      if (value.silence) preset.silence = true;
      if (value.targets !== undefined) {
        if (!Array.isArray(value.targets) || !value.targets.length || value.targets.length > 3) return null;
        const targets = value.targets.map(catalogTarget);
        if (!targets.every(row => row && row.kind !== "analysis") || targets[0].id !== target.id ||
            new Set(targets.map(row=>row.id.split(":")[0])).size !== targets.length) return null;
        preset.targets = targets;
      } else if (target.kind !== "analysis") preset.targets = [target];
      if (limbo) preset.limbo = limbo;
      if (value.extra) {
        if (!["target","current","rerun","mainline"].includes(value.extra.mode) || value.extra.candy) return null;
        preset.extra = normalizePreset(value.extra);
        if (!preset.extra || preset.extra.target?.kind === "analysis") return null;
      }
      preset.budget = value.budget ?? "count";
      if (!["count", "all"].includes(preset.budget) ||
          (preset.budget === "all" && (value.count !== 999 || target.kind === "analysis"))) return null;
    }
    return preset;
  }
  if (value.mode === "mainline") {
    if (!mainlineStages.includes(value.stage)) return null;
    return { mode: value.mode, stage: value.stage, difficulty: value.stage.endsWith("E") ? "厄险" : "故事",
      count: value.count, candy: value.candy };
  }
  if (!["current", "rerun"].includes(value.mode) || !["艰难", "意外", "故事"].includes(value.difficulty)) return null;
  return { mode: value.mode, difficulty: value.difficulty, count: value.count, candy: value.candy };
}

function credentialsFor(data) {
  const account = data.account ?? "";
  const password = data.password ?? "";
  if (typeof account !== "string" || typeof password !== "string" || account.length > 128 ||
      password.length > 256 || /[\x00-\x1f\x7f]/.test(account + password)) return null;
  if (!!account.trim() !== !!password || (!loginModes.has(data.mode) && (account || password))) return null;
  if (data.sdkConsent !== undefined && typeof data.sdkConsent !== "boolean") return null;
  if (data.sdkConsent === true && (!account.trim() || (data.loginMethod !== undefined && data.loginMethod !== "password"))) return null;
  return data.sdkConsent === true ? { account: account.trim(), password, sdkConsent: true } : { account: account.trim(), password };
}

function copyLimboReceipt(raw, target) {
  const bounded = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  if (Array.isArray(raw.limboReceipts)) {
    const wins = [];
    for (const row of raw.limboReceipts.slice(0,14)) {
      if (!bounded(row?.floor,1,7) || !bounded(row.half,1,2) || row.team !== row.half ||
          wins.some(win => win.floor === row.floor && win.half === row.half)) continue;
      wins.push({floor:row.floor,half:row.half,team:row.team});
    }
    target.limboReceipts = wins;
    target.limboCompleted = wins.length;
  } else if (bounded(raw.limboCompleted,0,14)) target.limboCompleted = raw.limboCompleted;
  const progress = raw.limboProgress;
  if (limboReasons.has(progress?.reason)) {
    const checked = {reason:progress.reason};
    if (bounded(progress.floor,1,7)) checked.floor = progress.floor;
    if (bounded(progress.half,1,2)) checked.half = progress.half;
    if (bounded(progress.stars,0,6)) checked.stars = progress.stars;
    target.limboProgress = checked;
  }
  if (/^[a-f0-9]{64}$/.test(raw.limboSession || "")) target.limboSession = raw.limboSession;
  if (typeof raw.limboEvidence?.resetAttempted === "boolean" && typeof raw.limboEvidence.resetConfirmed === "boolean" &&
      typeof raw.limboEvidence.hadPossibleEntry === "boolean") {
    const {resetAttempted,resetConfirmed,hadPossibleEntry} = raw.limboEvidence;
    target.limboEvidence = {resetAttempted,resetConfirmed,hadPossibleEntry};
    if (hadPossibleEntry && [1,2].includes(raw.limboEvidence.entryHalf)) {
      target.limboEvidence.entryHalf = raw.limboEvidence.entryHalf;
    }
  }
  if (/^[a-f0-9]{32}$/.test(raw.limboResumeId || "")) target.limboResumeId = raw.limboResumeId;
}

function copyStoryProgress(raw, target) {
  const p = raw.storyProgress;
  if (!p || !/^[0-9]{1,8}$/.test(p.event) || !["story","explore"].includes(p.mode)) return;
  const checked = {event:String(p.event),mode:p.mode};
  for (const [key,max] of [["storyWins",20],["exploreWins",20],["storyScenes",20],["rewards",76]]) {
    if (!Number.isInteger(p[key]) || p[key]<0 || p[key]>max) return;
    checked[key]=p[key];
  }
  // Stage references are public identifiers; do not persist arbitrary worker strings.
  if (typeof p.lastStage === "string" && /^[\dA-Za-z\u3400-\u9fff ⅠⅡⅢ·._-]{0,50}$/u.test(p.lastStage)) checked.lastStage=p.lastStage;
  if (p.mode === "explore" && Array.isArray(p.confirmedExplorationStages) &&
      p.confirmedExplorationStages.every(stage=>explorationStages.includes(stage))) {
    checked.confirmedExplorationStages = [...new Set(p.confirmedExplorationStages)];
    if (typeof p.rewardsChecked === "boolean") checked.rewardsChecked = p.rewardsChecked;
    if (typeof p.session === "string" && /^[0-9a-f]{64}$/.test(p.session)) checked.session = p.session;
    if (explorationStages.includes(p.recoveredVictoryStage)) checked.recoveredVictoryStage = p.recoveredVictoryStage;
  }
  target.storyProgress=checked;
}

function copyChapterProgress(raw,target) {
  const p=raw.chapterProgress;
  if (p?.chapter!==1 || !Array.isArray(p.confirmedStages) || p.confirmedStages.length>20) return;
  const checked={chapter:1,confirmedStages:p.confirmedStages.filter(s=>typeof s==="string" || Number.isSafeInteger(s)).map(s=>String(s).slice(0,42))};
  for (const key of ["wins","dialogs"]) if (Number.isSafeInteger(p[key]) && p[key]>=0) checked[key]=p[key];
  if (typeof p.lastStage==="string") checked.lastStage=p.lastStage.slice(0,80);
  target.chapterProgress=checked;
}

function copySessionConflict(raw, target) {
  const event = raw.sessionConflict;
  if (event?.kind === "other-device" && typeof event.beforeGameplay === "boolean" &&
      typeof event.occurredAt === "string" && Number.isFinite(Date.parse(event.occurredAt))) {
    target.sessionConflict = {kind:"other-device",beforeGameplay:event.beforeGameplay,
      occurredAt:new Date(event.occurredAt).toISOString()};
  }
}

function copyBattleSpeed(raw, target) {
  if (["pending", "verified", "direct"].includes(raw.battleSpeed?.state)) {
    target.battleSpeed = {state:raw.battleSpeed.state};
  }
}

function explorationReviewStage(row) {
  const p = row?.storyProgress;
  if (row?.preset?.mode !== "exploration" || row.sessionConflict || row.state !== "incomplete" ||
      row.phases?.exploration?.state !== "unverified" || p?.event !== "14101" || p.mode !== "explore" ||
      !Array.isArray(p.confirmedExplorationStages) || p.rewardsChecked ||
      row.analysisDay !== new Date(Date.now()+4*3600000).toISOString().slice(0,10)) return null;
  const stage = Number(/^([0-9]{1,2})\s/.exec(p.lastStage || "")?.[1]);
  if (!explorationStages.includes(stage) || (row.preset.reviewStage && row.preset.reviewStage!==stage)) return null;
  return !p.confirmedExplorationStages.includes(stage) || (p.session && p.recoveredVictoryStage===stage) ? stage : null;
}

function limboContinuation(row) {
  if (row?.preset?.mode !== "limbo" || row.preset.scheduled || !["incomplete","stopped","failed","blocked"].includes(row.state) ||
      row.phases?.login?.state !== "done" || !row.phases.limbo || row.phases.logout ||
      row.phases.closeEmulator?.state === "done" || !row.limboProgress || !Array.isArray(row.limboReceipts) ||
      row.analysisDay !== new Date(Date.now()+4*3600000).toISOString().slice(0,10)) return null;
  const floor = row.preset.limbo.testFloor;
  if (!Number.isInteger(floor) || row.limboReceipts.some(win=>win.floor !== floor) ||
      ["complete","defeat","manual","locked"].includes(row.limboProgress.reason)) return null;
  let evidence = row.limboEvidence;
  // Older receipts may only retry initial navigation: no named planet, no
  // entry or victory, and a known location-read failure before reset was reached.
  if (!evidence) {
    if (row.limboReceipts.length || row.limboProgress.reason !== "unknown" || row.limboProgress.floor ||
        !/未能核实目标星球或酬劳面板|待核实步骤[：:].*(总览|酬劳|EX 编号)/.test(row.phases.limbo.message)) return null;
    evidence = {resetAttempted:false,resetConfirmed:false,hadPossibleEntry:false};
  }
  if ((evidence.resetAttempted || evidence.hadPossibleEntry || row.limboReceipts.length) && !row.limboSession) return null;
  const id = row.limboResumeId || createHash("sha256").update(JSON.stringify(
    [row.finishedAt,row.analysisDay,floor,row.phases.limbo.message])).digest("hex").slice(0,32);
  return {id, floor,day:row.analysisDay,session:row.limboSession,receipts:row.limboReceipts,progress:row.limboProgress,...evidence};
}

function publicReceipt(raw, secrets = []) {
  const preset = normalizePreset(raw?.preset);
  if (!preset || !terminal.has(raw.state)) return null;
  // Only protocol fields enter the durable record, including inside arrays.
  function clean(value) {
    let result = typeof value === "string" ? value : "";
    for (const secret of [token, ...secrets]) {
      if (secret) result = result.split(secret).join("•••");
    }
    return result.slice(0, 600);
  }
  const integer = (n, max = 999) => Number.isInteger(n) && n >= 0 && n <= max;
  const receipt = { state: raw.state, message: clean(raw.message), preset, phases: {},
    completed: integer(raw.completed) ? raw.completed : 0,
    freeCompleted: integer(raw.freeCompleted, 2) ? raw.freeCompleted : 0 };
  if (raw.executionLabel) receipt.executionLabel = clean(raw.executionLabel).slice(0,90);
  for (const key of phases) {
    const phase = raw.phases?.[key];
    if (phaseStates.has(phase?.state)) receipt.phases[key] = {state:phase.state, message:clean(phase.message)};
  }
  if (typeof raw.analysisDay === "string" && /^\d{4}-\d\d-\d\d$/.test(raw.analysisDay)) receipt.analysisDay = raw.analysisDay;
  for (const key of ["freeBefore", "freeRemaining"]) {
    if (raw[key] === null || integer(raw[key], 2)) receipt[key] = raw[key];
  }
  if (typeof raw.freeUncertainEntry === "boolean") receipt.freeUncertainEntry = raw.freeUncertainEntry;
  if (integer(raw.extraCompleted)) receipt.extraCompleted = raw.extraCompleted;
  copyLimboReceipt(raw, receipt);
  copyStoryProgress(raw, receipt);
  copyChapterProgress(raw, receipt);
  if (receipt.storyProgress?.lastStage) receipt.storyProgress.lastStage = clean(receipt.storyProgress.lastStage);
  copySessionConflict(raw, receipt);
  copyBattleSpeed(raw, receipt);
  if (Array.isArray(raw.materialResults)) {
    receipt.materialResults = [];
    for (const row of raw.materialResults.slice(0, 3)) {
      const target = row && catalogTarget(row);
      if (!target) continue;
      const result = { ...target, state: materialStates.has(row.state) ? row.state : "unverified",
        completed: integer(row.completed) ? row.completed : 0 };
      if (integer(row.firstAvailableAP, 99999)) result.firstAvailableAP = row.firstAvailableAP;
      const screen = row.lastStageReading;
      if (screen && integer(screen.availableAP, 99999) && integer(screen.costAP, 999) && screen.costAP > 0) {
        result.lastStageReading = { availableAP:screen.availableAP, costAP:screen.costAP };
        for (const key of ["chapter","episode","title","difficulty"]) {
          if (typeof screen[key] === "string") result.lastStageReading[key] = clean(screen[key]);
        }
      }
      receipt.materialResults.push(result);
    }
  }
  if (typeof raw.finishedAt === "string" && Number.isFinite(Date.parse(raw.finishedAt))) {
    receipt.finishedAt = new Date(raw.finishedAt).toISOString();
  }
  return receipt;
}

function persistManualReceipt(receipt) {
  fs.mkdirSync(dirname(receiptFile), {recursive:true, mode:0o700});
  const temp = receiptFile + "." + randomBytes(12).toString("hex") + ".tmp";
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(receipt), "utf8");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, receiptFile);
  } finally {
    fs.rmSync(temp, {force:true});
  }
}

function saveLastManualReceipt() {
  try { persistManualReceipt(status); }
  catch { status.message += " 本次回执未能保存到本机。"; }
}

function finishManualWake(state, message) {
  const {account,password} = manualWake;
  manualWake = null;
  status.state = state;
  status.message = message;
  if (status.phases.startEmulator?.state !== "done") {
    status.phases.startEmulator = {state:state === "stopped" ? "unverified" : "failed",message};
  }
  status = publicReceipt({...status,finishedAt:new Date().toISOString()},[account,password]);
  saveLastManualReceipt();
}

async function launchManualWhenReady(preset, credentials, executionLabel) {
  const message = "正在检查 MuMu 实例，未开启时将自动启动。";
  status = {state:"starting",message,preset,completed:0,freeCompleted:0,
    phases:{startEmulator:{state:"running",message}}};
  if (executionLabel) {
    for (const secret of [token,credentials.account,credentials.password]) {
      if (secret) executionLabel = executionLabel.split(secret).join("•••");
    }
    status.executionLabel = executionLabel.slice(0,90);
  }
  manualWake = credentials;
  try {
    const ready = await waitForEmulator(async () => {
      if (manualWake !== credentials) throw new Error("已取消等待 MuMu。");
      const result = await startConfiguredEmulator();
      if (manualWake === credentials && result.state === "starting") {
        status.message = result.message;
        status.phases.startEmulator.message = result.message;
      }
      return result;
    });
    if (manualWake !== credentials) return;
    launch(preset,credentials,false,null,{...ready,executionLabel:status.executionLabel});
    manualWake = null;
  } catch (error) {
    if (manualWake !== credentials) return;
    if (status.phases.startEmulator?.state === "done") {
      finishManualWake("failed","MuMu 已就绪，执行器启动失败：" + error.message);
    } else {
      finishManualWake("blocked","委托尚未进入游戏。" + error.message);
    }
  }
}

function launch(preset, credentials, scheduled = false, receiveReceipt = null, ready = null, priorLimbo = null, resultContext = null) {
  let emulatorWasOffline = false;
  const args = ["-B", "-u", join(__dirname, "mumu-worker.py"), "--root", root, "--adb", adb, "--address", address];
  if (preset?.closeEmulator) args.push("--node", process.execPath);
  if (preset) args.push("--preset", JSON.stringify(resultContext ? {...preset,resultContext} :
    priorLimbo ? {...preset,limboResume:priorLimbo} : preset));
  const login = loginModes.has(preset?.mode);
  if (login) args.push("--credentials-stdin");
  status = { ...(priorLimbo ? status : {}), state: preset ? "starting" : "checking", message: "正在检查 MuMu 与游戏状态。",
    preset, completed: 0, freeCompleted: 0, phases: priorLimbo ? {...status.phases} : {} };
  if (priorLimbo) {
    delete status.finishedAt;
    delete status.phases.closeEmulator;
  }
  if (!scheduled && !receiveReceipt && preset?.mode === "limbo") {
    status.limboResumeId = priorLimbo?.id || randomBytes(16).toString("hex");
    status.limboEvidence = priorLimbo ? {resetAttempted:priorLimbo.resetAttempted,
      resetConfirmed:priorLimbo.resetConfirmed,hadPossibleEntry:priorLimbo.hadPossibleEntry,
      ...(priorLimbo.entryHalf ? {entryHalf:priorLimbo.entryHalf} : {})} :
      {resetAttempted:false,resetConfirmed:false,hadPossibleEntry:false};
  }
  if (ready) status.phases.startEmulator = {state:"done",message:ready.message};
  if (ready?.executionLabel) status.executionLabel = ready.executionLabel;
  worker = spawn(python, args, { cwd: root, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
  worker.stdin.on("error", () => {});
  if (login) worker.stdin.write(JSON.stringify(credentials) + "\n", "utf8");
  worker.stderr.resume();
  createInterface({ input: worker.stdout }).on("line", (line) => {
    if (!line.startsWith("TIMEKEEPER ")) return;
    try {
      const receipt = JSON.parse(line.slice(11));
      const { state, completed, freeCompleted, message, phase, phaseState } = receipt;
      if (scheduled && state === "blocked" && receipt.retryBeforeStart === true && receipt.emulatorOffline === true) emulatorWasOffline = true;
      if (state && (status.state !== "stopping" || !active.has(state))) status.state = state;
      if (scheduled && state === "blocked" && receipt.retryBeforeStart === true) status.retryBeforeStart = true;
      if (Number.isInteger(completed)) status.completed = completed;
      if (Number.isInteger(freeCompleted) && freeCompleted >= 0 && freeCompleted <= 2) status.freeCompleted = freeCompleted;
      for (const key of ["analysisDay", "freeBefore", "freeRemaining", "freeUncertainEntry", "materialResults", "extraCompleted"]) {
        if (Object.hasOwn(receipt, key)) status[key] = receipt[key];
      }
      copyLimboReceipt(receipt, status);
      copyStoryProgress(receipt, status);
      copyChapterProgress(receipt, status);
      copySessionConflict(receipt, status);
      copyBattleSpeed(receipt, status);
      if (status.limboEvidence && receipt.limboProgress) {
        const r = receipt.limboProgress.reason;
        if (r === "reset_pending" || r === "reset") status.limboEvidence.resetAttempted = true;
        if (r === "reset") status.limboEvidence.resetConfirmed = true;
        if (r === "entering" || r === "pending") status.limboEvidence.hadPossibleEntry = true;
        if (r === "entering") {
          delete status.limboEvidence.entryHalf;
          if (receipt.limboProgress.floor === preset?.limbo?.testFloor && [1,2].includes(receipt.limboProgress.half)) {
            status.limboEvidence.entryHalf = receipt.limboProgress.half;
          }
        }
        if (r === "victory") {
          status.limboEvidence.hadPossibleEntry = false;
          delete status.limboEvidence.entryHalf;
        }
      }
      if (preset?.resume && receipt.materialReview) status.materialReview = receipt.materialReview;
      if (phases.has(phase) && phaseStates.has(phaseState)) {
        status.phases[phase] = { state: phaseState, message: String(message || "") };
        if (phase === "login" && phaseState === "done" && preset?.mode === "daily" && !preset.resume) {
          status.phases.mailbox ??= {state:"pending",message:"等待日常收尾时检查邮箱。"};
          status.phases.dreamWeekly ??= {state:"pending",message:"等待检查本周浅眠域训练报告。"};
          status.phases.revelry ??= {state:"pending",message:"等待检查吼吼狂欢夜任务。"};
        }
      }
      if (message) status.message = String(message);
      const storyCheckpoint = (preset?.storyProgress || preset?.mode==="exploration") &&
        (phase === "storyProgress" || phase === "exploration" || receipt.storyProgress);
      const limboCheckpoint = preset?.limbo?.enabled && status.limboProgress && (phases.has(phase) || receipt.battleSpeed);
      const chapterCheckpoint=preset?.mode==="chapterOne" && phase==="chapterOne";
      const silenceCheckpoint = (preset?.silence || preset?.mode === "silence") && ["silence","silenceReturn"].includes(phase);
      if ((storyCheckpoint || limboCheckpoint || chapterCheckpoint || silenceCheckpoint) && !terminal.has(state)) {
        // The worker reports a verified win before taking the next game action.
        // Persist the same evidence for a server restart, without redispatching it.
        const last = publicReceipt({...status,state:"incomplete"},[credentials.account,credentials.password]);
        try {
          if (scheduled) scheduler.checkpoint(last);
          else if (receiveReceipt) queue.checkpoint(last);
          else {
            if (last.phases.limbo?.state === "running") last.phases.limbo.state = "unverified";
            if (last.phases.storyProgress?.state === "running") last.phases.storyProgress.state = "unverified";
            for (const key of ["silence","silenceReturn"]) {
              if (last.phases[key]?.state === "running") last.phases[key].state = "unverified";
            }
            if (last.phases.exploration?.state === "running") last.phases.exploration.state = "unverified";
            if (last.phases.chapterOne?.state === "running") last.phases.chapterOne.state = "unverified";
            last.message = "执行器未收到本单结束回执。最后记录：" + last.message;
            persistManualReceipt(last);
          }
        } catch { console.error("挑战阶段回执暂未写入，保留本机执行进度。"); }
      }
    } catch {
      // Ignore non-protocol output from native dependencies.
    }
  });
  worker.on("error", (error) => {
    status = { ...status, state: "failed", message: "执行器启动失败：" + error.message };
  });
  worker.on("close", async (code) => {
    worker = null;
    if (status.state === "stopping") {
      status.state = "stopped";
      status.message = "执行器已停止，最后一步的游戏结算待核对。";
    } else if (active.has(status.state) || (preset && !terminal.has(status.state))) {
      status.state = "failed";
      status.message = "执行器意外退出（" + code + "），请先核对游戏中的结算记录。";
    }
    if (status.state === "done" && preset?.storyProgress && !preset.resume && !["done","skipped"].includes(status.phases.storyProgress?.state)) {
      status.state = "incomplete";
      status.message = "当期主线缺少完成回执，请核对本次各项结果。";
    }
    if (preset?.mode==="chapterOne" && status.state==="done" && (status.phases.chapterOne?.state!=="done" ||
        !status.chapterProgress?.confirmedStages.includes("天堂使徒"))) {
      status.state="incomplete";status.message="第一章末关通关回执待核实。";
    }
    if ((preset?.mode==="silence" || preset?.silence) && !preset.resume && status.state==="done" &&
        !["silence","silenceReturn"].every(k=>status.phases[k]?.state==="done")) {
      status.state="incomplete"; status.message="无声综合征结算或返回首页回执待核对。";
    }
    if (preset?.mode==="lucidscape" && status.state==="done" &&
        !["lucid1","lucid2","lucid3","lucid4","lucidRewards","lucidscape"].every(k=>status.phases[k]?.state==="done")) {
      status.state="incomplete"; status.message="醒梦域通关或酬劳回执尚不完整。";
    }
    if (preset?.mode==="exploration" && status.state==="done") {
      const progress=status.storyProgress;
      if (status.phases.exploration?.state!=="done" || progress?.event!=="14101" || progress.mode!=="explore" ||
          progress.rewardsChecked!==true || !explorationStages.every(stage=>progress.confirmedExplorationStages?.includes(stage))) {
        status.state="incomplete"; status.message="活动探索关卡或末关奖励缺少游戏回执。";
      }
    }
    if (scheduled) {
      const finished = status;
      if (emulatorWasOffline && !ready) {
        try {
          if (readWakePreference()) {
            const gameDay = () => Math.floor((Date.now() + 4*3600000)/86400000);
            const day = gameDay();
            status = {...finished,state:"starting",message:"定时委托正在启动 MuMu，等待实例连接。"};
            status.phases.startEmulator = {state:"running",message:status.message};
            const online = await waitForEmulator(startConfiguredEmulator);
            if (day !== gameDay()) throw new Error("已跨过北京时间 04:00，结束前一游戏日委托。");
            launch(preset,credentials,true,null,online);
            return;
          }
        } catch (error) {
          finished.message += " " + error.message;
          finished.phases.startEmulator = {state:"unverified",message:error.message};
          status = finished;
        }
      }
      const merged = scheduler.finish(finished);
      if (merged && status === finished) status = merged;
    }
    else if (preset) {
      status = publicReceipt({...status, finishedAt:new Date().toISOString()}, [credentials.account, credentials.password]);
      if (receiveReceipt) receiveReceipt(status);
      else saveLastManualReceipt();
    }
  });
}

const server = http.createServer(async (req, res) => {
  const originHeader = req.headers.origin;
  if (req.headers.host !== host || (originHeader && originHeader !== origin)) {
    send(res, 403, { error: "仅接受本机页面访问。" });
    return;
  }
  const route = req.url.split("?")[0];
  if (req.method === "GET" && route === "/api/status") {
    let visible = status;
    const current = queue.current();
    if (current) {
      const {preset,...queueProgress} = current;
      if (current.state === "starting") {
        const message = "正在等待本号的 MuMu 实例就绪。";
        visible = {preset,state:"starting",message,phases:{startEmulator:{state:"running",message}}};
      }
      visible = {...visible,queueProgress};
    }
    const continuation = !worker && !manualWake && !scheduler.active && !queue.active && limboContinuation(visible);
    const reviewStage = !worker && !manualWake && !scheduler.active && !queue.active && explorationReviewStage(visible);
    const progress = visible.storyProgress;
    const reviewRewards = reviewStage && progress.session && progress.recoveredVictoryStage === reviewStage &&
      explorationStages.every(stage=>progress.confirmedExplorationStages.includes(stage));
    send(res, 200, { ...visible, ...(continuation ? {canResumeLimbo:true,limboResumeId:continuation.id} : {}),
      ...(reviewRewards ? {reviewExplorationRewards:true} : {}),
      ...(reviewStage ? {reviewExplorationStage:reviewStage} : {}), token, capabilities:{sdkConsent:true, editSchedules:true, closeEmulator:true, accountQueue:true, singleOrder:true, intake:true, limboRetest:true, storyProgress:true, chapterOne:true, lucidscape:true, silence:true, exploration:true, explorationReview:true, manualWake:true, windowsStartup:process.platform === "win32"} });
    return;
  }
  if (req.method === "GET" && route === "/api/startup") {
    try { send(res,200,await manageStartup("Status",{root,adb,address})); }
    catch (error) { send(res,503,{error:error.message}); }
    return;
  }
  if (req.method === "GET" && route === "/api/emulator/preferences") {
    try { send(res,200,{launchWhenDue:readWakePreference()}); }
    catch (error) { send(res,503,{error:error.message}); }
    return;
  }
  if (req.method === "GET" && route === "/api/schedules") {
    try {
      const schedules = scheduler.list();
      const savedLogins = schedules.filter(p=>p.loginMethod === "password").map(p=>({source:"schedule",id:p.id,label:p.label}));
      try {
        for (const {id,label,serviceStatus} of queue.snapshot().profiles) {
          if (!serviceStatus || serviceStatus==="active") savedLogins.push({source:"profile",id,label});
        }
      } catch { /* A damaged account queue must not hide existing plans. */ }
      send(res,200,{schedules,savedLogins});
    }
    catch (error) { send(res, 503, { error: error.message }); }
    return;
  }
  if (req.method === "GET" && route === "/api/intake") {
    try { send(res,200,intake.snapshot()); } catch { send(res,503,{error:"号主委托记录暂不可用。"}); }
    return;
  }
  if (req.method === "GET" && route === "/api/queue") {
    try { send(res,200,queue.snapshot()); }
    catch { send(res,503,{error:"无法读取本机账号档案与队列。"}); }
    return;
  }
  if (req.method === "GET" && Object.hasOwn(routes, route)) {
    const [file, mime] = routes[route];
    if (route === "/mumu-runner.zip" && !existsSync(join(__dirname,file))) {
      send(res,404,{error:"当前执行器已安装。可从网站的连接说明下载新的安装包。"});
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer",
    });
    if (route === "/mumu-setup.html") {
      const html = readFileSync(join(__dirname,file),"utf8");
      res.end(html.replace(/<li data-install-package>[^]*?<\/li>/, "<li>本机执行器已安装。将本机执行台加入浏览器收藏夹，或双击启动器打开。</li>"));
    } else res.end(readFileSync(join(__dirname, file)));
    return;
  }
  const scheduleAction = ["/api/schedules/save","/api/schedules/time","/api/schedules/toggle","/api/schedules/delete","/api/schedules/retry","/api/schedules/resume","/api/schedules/once"].includes(route);
  const queueAction = ["/api/queue/save","/api/queue/run","/api/queue/retry-conflict","/api/profiles/save","/api/profiles/from-plan","/api/profiles/delete"].includes(route);
  const intakeAction = ["/api/intake/invite","/api/intake/import","/api/intake/apply","/api/intake/cancel","/api/intake/refresh"].includes(route);
  if (req.method !== "POST" || (!intakeAction && !queueAction && !scheduleAction && !["/api/check", "/api/run", "/api/limbo/resume", "/api/stop", "/api/startup", "/api/emulator/start", "/api/emulator/preferences"].includes(route))) {
    send(res, 404, { error: "找不到请求的功能。" });
    return;
  }
  if (originHeader !== origin || req.headers["x-timekeeper-token"] !== token ||
      !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
    send(res, 403, { error: "请从本机执行页面发起请求。" });
    return;
  }
  try {
    if (route === "/api/stop") {
      if (manualWake) {
        finishManualWake("stopped","已停止等待 MuMu，委托尚未进入游戏。");
        send(res,202,status);
        return;
      }
      if (!worker || !active.has(status.state) || ["checking","closing"].includes(status.state)) {
        send(res, 409, { error: "当前没有正在执行的活动任务。" });
        return;
      }
      status.state = "stopping";
      status.message = "已请求停止，等待当前步骤退出。";
      worker.stdin.write("stop\n");
      send(res, 202, status);
      return;
    }
    const data = await body(req);
    if (route === "/api/limbo/resume") {
      if (worker || manualWake || queue.active || scheduler.active) { send(res,409,{error:"执行器正在运行。"}); return; }
      const scope = limboContinuation(status);
      if (!scope || !data || Object.keys(data).length !== 1 || data.id !== scope.id) {
        send(res,400,{error:"原单或深眠现场的续办凭据已失效，请刷新回执。"}); return;
      }
      launch(status.preset,{account:"",password:""},false,null,null,scope);
      send(res,202,status); return;
    }
    if (intakeAction) {
      const op=route.slice("/api/intake/".length);
      const keys={invite:["profileId","label"],import:["reference"],apply:["id","profileId","revision","preset","period"],cancel:["id","revision"],refresh:[]}[op];
      if (!data || Array.isArray(data) || typeof data!=="object" || Object.keys(data).some(k=>!keys.includes(k))) {
        send(res,400,{error:"号主委托参数无效。"}); return;
      }
      if (op==="invite") { send(res,201,await intake.invite(data)); return; }
      if (op==="import") await intake.importReference(data.reference);
      if (op==="apply") intake.apply(data);
      if (op==="cancel") intake.cancel(data.id,data.revision);
      if (op==="refresh") await intake.refresh();
      send(res,200,intake.snapshot()); return;
    }
    if (queueAction) {
      if (route === "/api/profiles/save") {
        if (data.retainCredentials === true && ["account","password","sdkConsent"].some(k=>Object.hasOwn(data,k)))
          throw new Error("沿用已保存凭据时不可同时替换登录设置。");
        const credentials = data.retainCredentials === true ? undefined : credentialsFor({...data,mode:"daily"});
        queue.saveProfile({id:data.id,label:data.label,preset:data.preset,credentials,retainCredentials:data.retainCredentials});
      } else if (route === "/api/profiles/from-plan") {
        if (!data || typeof data.id !== "string" || Object.keys(data).length !== 1) throw new Error("请选择一张本机日常计划。");
        queue.importPlan(scheduler.profileTemplate(data.id));
      } else if (route === "/api/profiles/delete") queue.remove(data.id);
      else if (route === "/api/queue/save") queue.savePlan(data);
      else if (route === "/api/queue/retry-conflict") queue.retryConflict(data);
      else queue.begin(data.ids);
      send(res,route === "/api/queue/run" ? 202 : 200,queue.snapshot()); return;
    }
    if (route === "/api/emulator/start") {
      if (!data || Array.isArray(data) || typeof data !== "object" || Object.keys(data).length) {
        send(res,400,{error:"本机实例由执行器配置决定。"}); return;
      }
      try {
        const result = await startConfiguredEmulator();
        send(res,result.state === "manual" ? 409 : 200,result.state === "manual" ? {error:result.message} : result);
      } catch { send(res,503,{error:"未能启动配置的 MuMu 实例。请从 MuMu 多开器核对该实例。"}); }
      return;
    }
    if (route === "/api/emulator/preferences") {
      if (typeof data?.launchWhenDue !== "boolean" || Object.keys(data).length !== 1) {
        send(res,400,{error:"请选择是否在定时委托到点时启动 MuMu。"}); return;
      }
      try {
        saveWakePreference(data.launchWhenDue);
        send(res,200,{launchWhenDue:data.launchWhenDue,message:"定时委托的模拟器启动设置已保存。"});
      } catch { send(res,503,{error:"本机设置保存失败。"}); }
      return;
    }
    if (route === "/api/startup") {
      if (!data || typeof data.enabled !== "boolean" || Object.keys(data).length !== 1) {
        send(res,400,{error:"请选择启用或关闭 Windows 登录自启。"}); return;
      }
      try { send(res,200,await manageStartup(data.enabled ? "Install" : "Remove",{root,adb,address})); }
      catch (error) { send(res,503,{error:error.message}); }
      return;
    }
    if (route === "/api/schedules/once") {
      if (typeof data?.id !== "string" || Object.keys(data).length !== 1) {
        send(res,400,{error:"执行一次仅接受已保存的计划编号。"}); return;
      }
      if (worker || manualWake || queue.active || scheduler.active) {
        send(res,409,{error:"请等待当前委托结束。"}); return;
      }
      const saved = scheduler.singleOrder(data.id);
      const preset = normalizePreset(saved.preset);
      const credentials = credentialsFor({...saved.credentials,mode:preset?.mode});
      if (!preset || !scheduledModes.has(preset.mode) || preset.limbo?.testFloor !== undefined || !credentials) {
        send(res,400,{error:"请先核对原计划的任务和登录设置。"}); return;
      }
      void launchManualWhenReady({...preset,scheduled:true,keepSession:!credentials.account},credentials,saved.label);
      send(res,202,status); return;
    }
    if (scheduleAction) {
      let schedules;
      if (route === "/api/schedules/save") {
        const preset = normalizePreset(data.preset);
        const retain = data.retainCredentials === true;
        if (retain && ["account","password","sdkConsent","loginMethod","credentials"].some(key => Object.hasOwn(data,key))) {
          send(res, 400, {error:"沿用计划账号时，请勿同时提交登录设置。"}); return;
        }
        const credentials = retain ? undefined : credentialsFor({mode:preset?.mode,account:data.account,password:data.password,
          sdkConsent:data.sdkConsent,loginMethod:data.loginMethod});
        if (!preset || !scheduledModes.has(preset.mode) || preset.limbo?.testFloor !== undefined || (!retain && !credentials)) {
          send(res, 400, {error:"请检查每日委托和本机登录方式。"}); return;
        }
        schedules = scheduler.save({id:data.id,label:data.label,time:data.time,preset,credentials,
          retainCredentials:data.retainCredentials,editExisting:data.editExisting,createOnly:data.createOnly});
      } else if (route === "/api/schedules/retry" || route === "/api/schedules/resume") {
        if (typeof data?.id !== "string" || Object.keys(data).length !== 1)
          throw new Error("补试只接受原定时委托编号。");
        schedules = scheduler.retry(data.id,route.endsWith("/resume") ? "resume" : "manual");
        send(res,200,{schedules,retryAt:schedules.find(row=>row.id===data.id).lastRun.retryAt}); return;
      } else if (route === "/api/schedules/time") schedules = scheduler.retime(data.id,data.time);
      else if (route === "/api/schedules/toggle") schedules = scheduler.toggle(data.id,data.enabled);
      else schedules = scheduler.remove(data.id);
      send(res, 200, {schedules}); return;
    }
    const preset = route === "/api/run" ? normalizePreset(data) : null;
    if (route === "/api/run" && data && (Object.hasOwn(data,"resume") || Object.hasOwn(data,"limboResume"))) {
      send(res,400,{error:"续办必须使用原定时委托的核对回执。"}); return;
    }
    let credentials = route === "/api/run" && data ? credentialsFor(data) : {};
    let executionLabel;
    if (route === "/api/run" && data?.savedLogin !== undefined) {
      const ref = data.savedLogin;
      if (!loginModes.has(preset?.mode) || !ref || typeof ref.id !== "string" || Object.keys(ref).length !== 2 ||
          !["profile","schedule"].includes(ref.source) ||
          ["account","password","sdkConsent","loginMethod"].some(key=>Object.hasOwn(data,key))) {
        send(res,400,{error:"仅可选择一份本机登录档案。"}); return;
      }
      try {
        const saved = ref.source === "profile" ? queue.savedLogin(ref.id) : scheduler.singleOrder(ref.id);
        credentials = credentialsFor({...saved.credentials,mode:preset.mode});
        executionLabel = saved.label;
        if (!credentials?.account) throw new Error();
      } catch (e) {send(res,400,{error:e.message.startsWith("服务期") ? e.message : "本机登录档案不可用，请重新选择。"}); return;}
    }
    if (route === "/api/run" && (!preset || !credentials)) {
      send(res, 400, { error: "请检查目标关卡、次数和登录方式。使用密码登录时须同时填写账号和密码。" });
      return;
    }
    if (worker || manualWake || queue.active || scheduler.active) {
      send(res, 409, { error: "请等待当前检查或刷取结束。" });
      return;
    }
    if (preset?.mode === "exploration" && preset.reviewStage) {
      if (explorationReviewStage(status) !== preset.reviewStage) {
        send(res,409,{error:"原探索委托或本游戏日的待核实关卡已变化。"}); return;
      }
      const p = status.storyProgress;
      const context = p.session ? {session:p.session,victory:p.recoveredVictoryStage===preset.reviewStage} : null;
      if (context?.victory && explorationStages.every(stage=>p.confirmedExplorationStages.includes(stage))) context.rewards=p.rewards;
      launch(preset,{},false,null,null,null,context);
    } else if (preset?.mode === "exploration") launch(preset, {});
    else if (preset) void launchManualWhenReady(preset,credentials,executionLabel);
    else launch(null,credentials);
    send(res, 202, status);
  } catch (error) {
    const code = scheduleAction && error.code === "PLAN_EXISTS" ? 409 : 400;
    send(res, code, { error: (scheduleAction || queueAction || intakeAction) && !(error instanceof SyntaxError) ? error.message : "无法读取预设。" });
  }
});
server.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
server.listen(port, "127.0.0.1", () => { console.log("司辰事务所 MuMu 执行器  " + origin + "/"); scheduler.start(); queue.start(); intake.start(); });
server.on("close", () => { scheduler.stop(); queue.stop(); intake.stop(); });
process.on("SIGINT", () => {
  if (worker || manualWake || queue.active || scheduler.active) {
    console.log("停止游戏任务后，或等待连接检查结束后，再关闭执行器。");
    return;
  }
  server.close();
});
