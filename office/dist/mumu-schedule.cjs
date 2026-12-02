"use strict";

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { dirname, join } = require("node:path");
const { spawnSync } = require("node:child_process");

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const SHANGHAI = 480 * MINUTE;
const RESET = 240 * MINUTE;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const FINAL = new Set(["done", "blocked", "incomplete", "stopped", "failed"]);
const STATE_FILE = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
  "TimekeeperOffice", "schedules-v1.json");

// Each game day is [04:00, next 04:00) in China. UTC arithmetic keeps the
// PC's configured timezone and daylight-saving transitions out of the calculation.
function occurrence(time, now) {
  const start = Math.floor((now + SHANGHAI - RESET) / DAY) * DAY - SHANGHAI + RESET;
  const [hours, minutes] = time.split(":").map(Number);
  const offset = ((60 * hours + minutes - 240 + 1440) % 1440) * MINUTE;
  return { day: new Date(start + SHANGHAI).toISOString().slice(0, 10), at: start + offset };
}

function dueAt(row, now) {
  const slot = occurrence(row.time, now);
  // Offline catchup applies only to a plan already enabled at its scheduled time.
  if (row.eligibleFrom > slot.at) return null;
  if (row.lastRun && row.lastRun.day >= slot.day) {
    const retryAt = Date.parse(row.lastRun.retryAt);
    const kind = row.lastRun.retryKind;
    const retryAllowed = kind === "resume" ? resumePhases(row,now).length > 0 :
      kind === "manual" ? safeLoginRetry(row,now) : row.lastRun.state === "blocked";
    if (row.lastRun.day !== slot.day || !retryAllowed || !Number.isFinite(retryAt) ||
        occurrence(row.time, retryAt).day !== slot.day) return null;
    return { day: slot.day, at: Math.max(slot.at, retryAt) };
  }
  return slot;
}

function following(row, now) {
  if (!row.enabled) return null;
  const current = dueAt(row, now);
  if (current) return new Date(current.at).toISOString();
  // Also handle a PC clock that was corrected backwards after an earlier run.
  const lastStart = row.lastRun ? Date.parse(row.lastRun.day + "T04:00:00+08:00") + DAY : 0;
  const next = Math.max(now + DAY, row.eligibleFrom, lastStart);
  const slot = occurrence(row.time, next);
  return new Date(slot.at < row.eligibleFrom ? slot.at + DAY : slot.at).toISOString();
}

// A zero count alone is ambiguous after a crash or after entering a stage.
// Permit only a recorded login failure before any daily task was reached.
function safeLoginRetry(row, now) {
  const r = row?.lastRun;
  if (!row?.enabled || !["daily","limbo","silence"].includes(row.preset?.mode) || row.preset.limbo?.testFloor !== undefined || row.retryInvalidated ||
      !r || !["blocked","incomplete","failed"].includes(r.state) ||
      r.day !== occurrence(row.time,now).day || r.analysisDay !== r.day ||
      row.eligibleFrom > occurrence(row.time,now).at || !Number.isFinite(Date.parse(r.finishedAt)) ||
      r.completed !== 0 || r.freeCompleted !== 0 || r.extraCompleted !== 0 ||
      (r.limboCompleted ?? 0) !== 0 || r.limboProgress || r.freeBefore !== null || r.freeRemaining !== null ||
      !Array.isArray(r.materialResults) || r.materialResults.length !== 0 ||
      (r.limboReceipts && (!Array.isArray(r.limboReceipts) || r.limboReceipts.length))) return false;
  const p = r.phases;
  return !!p && ["unverified","failed"].includes(p.login?.state) &&
    !String(p.login.message).includes("已处理登录奖励弹窗") &&
    Object.keys(p).every(key=>["startEmulator","login","closeEmulator"].includes(key)) &&
    (!p.closeEmulator || p.closeEmulator.state === "skipped");
}

const settled = phase => ["done","skipped"].includes(phase?.state);
const gameSteps = ["freeAnalysis","wilderness","dailyTasks","weeklyTasks","jukebox","focus"];
const fields = ["completed","freeCompleted","analysisDay","freeBefore","freeRemaining","freeUncertainEntry",
  "materialResults","materialReview","extraCompleted","phases","limboCompleted","limboReceipts","limboProgress","storyProgress","battleSpeed"];

function confirmedPriorLogin(run) {
  // A failed re-login may be repeated only after both original free victories
  // were settled. The worker must still authenticate and may only read zero.
  if (run?.source !== "resume" || run.freeBefore !== 2 || run.freeCompleted !== 2 ||
      run.freeUncertainEntry !== false || !Array.isArray(run.materialResults) ||
      ![0,null].includes(run.freeRemaining)) return false;
  return (run.previousAttempts || []).some(attempt=>attempt.day === run.day && attempt.analysisDay === run.day &&
    attempt.phases?.login?.state === "done" && attempt.freeBefore === 2 && attempt.freeCompleted === 2 &&
    attempt.freeUncertainEntry === false && attempt.completed === run.completed &&
    Array.isArray(attempt.materialResults) && attempt.materialResults.length === run.materialResults.length &&
    attempt.materialResults.every((row,index)=>row.stage === run.materialResults[index].stage &&
      row.id === run.materialResults[index].id && row.completed === run.materialResults[index].completed));
}

function resumePhases(row, now) {
  const r = row?.lastRun;
  const materialPhase = r?.phases?.material?.state;
  const materialRows = r?.materialResults;
  const hasUnresolved = materialPhase === "unverified" && Array.isArray(materialRows) &&
    materialRows.some(m=>m?.state === "unverified");
  if (!row?.enabled || !row.cipher || row.retryInvalidated || row.preset?.mode !== "daily" ||
      !r || !["incomplete","failed","blocked"].includes(r.state) || !Number.isFinite(Date.parse(r.finishedAt)) ||
      r.day !== occurrence(row.time,now).day || r.analysisDay !== r.day ||
      (r.phases?.login?.state !== "done" && !confirmedPriorLogin(r)) ||
      (!settled(r.phases.material) && !hasUnresolved) || !Number.isInteger(r.completed) || r.completed < 0 ||
      !Array.isArray(materialRows) || materialRows.some(m=>!Number.isInteger(m?.completed) || m.completed < 0 ||
        !(["done","insufficient","locked"].includes(m.state) || (hasUnresolved && ["ready","unverified"].includes(m.state)))) ||
      r.materialResults.reduce((n,m)=>n+m.completed,0) !== r.completed ||
      (row.preset.extra && !settled(r.phases.extra)) || (row.preset.storyProgress && !settled(r.phases.storyProgress))) return [];
  if (row.preset.silence && (r.phases.silence?.state !== "done" || r.phases.silenceReturn?.state !== "done")) return [];
  if (row.preset.limbo?.enabled && !settled(r.phases.limbo)) {
    const handoff = r.limboProgress;
    if (r.phases.limbo?.state !== "manual" || handoff?.reason !== "manual" || !Number.isInteger(handoff.floor) ||
        handoff.floor < row.preset.limbo.manualFrom || handoff.floor > 7) return [];
  }
  if (r.freeUncertainEntry === true || !Number.isInteger(r.freeBefore) || r.freeBefore<0 || r.freeBefore>2 ||
      !Number.isInteger(r.freeCompleted) || r.freeCompleted<0 || r.freeCompleted>r.freeBefore) return [];
  const steps = gameSteps.filter(key=>!settled(r.phases[key]));
  for (const key of ["dreamWeekly","revelry"]) {
    if (r.phases[key] && !settled(r.phases[key])) steps.push(key);
  }
  if (r.phases.mailbox && !settled(r.phases.mailbox)) steps.push("mailbox");
  if (steps.includes("freeAnalysis")) {
    if (r.freeBefore === 0) return [];
    // Old workers had no explicit marker. This specific pre-entry read failed
    // before a new dispatch, following a confirmed earlier victory.
    if (r.freeUncertainEntry !== false && !(r.freeCompleted > 0 &&
        r.phases.freeAnalysis?.message === "未确认本游戏日意志解析 07 剩余免费次数。")) return [];
  }
  if (!steps.length && r.phases.logout?.state === "done" &&
      (!row.preset.closeEmulator || r.phases.closeEmulator?.state==="done")) return [];
  steps.push("logout");
  if (row.preset.closeEmulator) steps.push("closeEmulator");
  return steps;
}

function resumeData(row, steps) {
  const previous = {};
  for (const key of fields) if (row.lastRun[key] !== undefined) previous[key] = structuredClone(row.lastRun[key]);
  if (row.lastRun.phases?.login?.state !== "done" && confirmedPriorLogin(row.lastRun)) previous.priorLoginVerified = true;
  const source = materialSource(row.lastRun);
  if (source) {
    previous.startedAt = source.startedAt;
    previous.finishedAt = source.finishedAt;
  }
  return {day:row.lastRun.day,steps,previous};
}

function materialSource(lastRun) {
  const attempts = [...(lastRun.previousAttempts || []),lastRun];
  return attempts.reverse().find(r=>r.source !== "resume" && r.day === lastRun.day &&
    r.phases?.material?.state === "unverified" && r.completed === lastRun.completed &&
    JSON.stringify(r.materialResults) === JSON.stringify(lastRun.materialResults));
}

function checkedMaterialReview(prior, history, review) {
  if (prior.phases?.material?.state !== "unverified" || review?.noEntry !== true) return null;
  const uncertain = prior.materialResults.filter(m=>m.state === "unverified");
  const row = uncertain[0];
  if (uncertain.length!==1 || row.stage!==review.stage || row.completed!==review.completed ||
      prior.materialResults.some(m=>!["unverified","done","insufficient"].includes(m.state)) ||
      !Number.isInteger(review.availableAP) || review.availableAP<0 || !Number.isInteger(review.costAP) ||
      review.costAP<=review.availableAP || row.lastStageReading?.costAP!==review.costAP ||
      !/^[1-9]\d{0,18}$/.test(String(review.taskId)) || typeof review.observedAt!=="string" ||
      !/(Z|[+-]\d{2}:\d{2})$/i.test(review.observedAt)) return null;
  const source = materialSource({...prior,previousAttempts:history});
  const observed = Date.parse(review.observedAt);
  if (!(Date.parse(source?.startedAt)<=observed && observed<=Date.parse(source?.finishedAt))) return null;
  return {stage:row.stage,completed:row.completed,noEntry:true,availableAP:review.availableAP,costAP:review.costAP,
    taskId:String(review.taskId), observedAt:new Date(observed).toISOString()};
}

function dpapi(method, input) {
  if (process.platform !== "win32") throw new Error("保存账号密码需要 Windows 当前用户的数据保护功能。");
  const operation = method === "Protect" ? "Protect" : "Unprotect";
  const source = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser",
    "$out=[Security.Cryptography.ProtectedData]::" + operation + "($bytes,$null,$scope)",
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join(";");
  const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", source], {
    input: input.toString("base64"), encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  if (result.status !== 0 || !result.stdout || !/^[A-Za-z0-9+/]+=*$/.test(result.stdout))
    throw new Error("无法使用当前 Windows 用户保护或读取凭据。请重新保存定时委托。");
  return Buffer.from(result.stdout, "base64");
}
const windowsVault = {
  seal(credentials) {
    const clear = Buffer.from(JSON.stringify(credentials));
    try { return dpapi("Protect", clear).toString("base64"); }
    finally { clear.fill(0); }
  },
  open(cipher) {
    const clear = dpapi("Unprotect", Buffer.from(cipher, "base64"));
    try { return JSON.parse(clear.toString("utf8")); }
    finally { clear.fill(0); }
  },
};

// Windows indexers can briefly hold a freshly written file without sharing
// delete access. Keep the atomic replacement and retry only that transient I/O.
function replaceFile(temp, target) {
  for (let attempt=0;;attempt++) {
    try { fs.renameSync(temp,target); return; }
    catch (e) {
      if (process.platform!=="win32" || attempt>=5 || !["EBUSY","EACCES","EPERM"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20*(attempt+1));
    }
  }
}

class Scheduler {
  constructor({ busy, launch, canEnable = () => {}, file = STATE_FILE, clock = Date.now, vault = windowsVault }) {
    this.busy = busy;
    this.canEnable = canEnable;
    this.launch = launch;
    this.file = file;
    this.clock = clock;
    this.vault = vault;
    this.active = null;
    this.pendingFinish = null;
    this.timer = null;
    this.rows = null;
  }

  load() {
    if (this.rows) return this.rows;
    try {
      const { version, schedules } = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (version !== 1 || !Array.isArray(schedules) || !schedules.every(row => row &&
          ID.test(row.id) && CLOCK.test(row.time) && typeof row.enabled === "boolean" &&
          Number.isFinite(row.eligibleFrom) && typeof row.preset?.mode === "string"))
        throw new Error();
      this.rows = schedules;
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("本机定时记录无法读取，请检查 schedules-v1.json。");
      this.rows = [];
    }
    return this.rows;
  }

  commit(rows) {
    const dir = dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ version: 1, schedules: rows }));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      replaceFile(temp, this.file);
      this.rows = rows;
    } catch {
      throw new Error("无法写入本机定时记录，本次修改未生效。");
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }

  list() {
    const now = this.clock();
    return this.load().map(row => ({
      id: row.id, label: row.label, time: row.time, enabled: row.enabled, preset: row.preset,
      loginMethod: row.cipher ? "password" : "session", lastRun: row.lastRun,
      nextRunAt: following(row, now),
      canRetry: !this.active && !this.busy() && !row.lastRun?.retryAt && safeLoginRetry(row,now),
      canResume: !this.active && !this.busy() && !row.lastRun?.retryAt && resumePhases(row,now).length > 0,
      resumePhases: resumePhases(row,now),
    }));
  }

  save({ id = randomUUID(), label = "每日委托", time = "12:00", preset, credentials,
         retainCredentials = false, editExisting = false, createOnly = false }) {
    if (typeof id !== "string" || !ID.test(id) || typeof label !== "string" || !label.trim() ||
        label.length > 80 || typeof time !== "string" || !CLOCK.test(time) ||
        typeof preset?.mode !== "string" || preset.limbo?.testFloor !== undefined ||
        "account" in preset || "password" in preset || "sdkConsent" in preset)
      throw new Error("请检查定时委托的名称、时间和每日预设。");
    const rows = this.load();
    const prior = rows.find(row => row.id === id);
    const now = this.clock();
    if (typeof editExisting !== "boolean" || typeof retainCredentials !== "boolean" ||
        typeof createOnly !== "boolean" || (createOnly && (retainCredentials || editExisting)))
      throw new Error("计划编辑参数无效。");
    if (createOnly && prior) {
      throw Object.assign(new Error("此委托已保存为每日计划。请返回总览，打开原计划进行编辑。"), {code:"PLAN_EXISTS"});
    }
    if ((editExisting || retainCredentials) && !prior) throw new Error("原计划已不存在，请重新选择。");
    if (retainCredentials && (credentials !== undefined || !prior.cipher))
      throw new Error("此计划没有可沿用的加密账号，或同时提交了新的登录设置。");
    if (this.active === id) throw new Error("此委托正在执行，请在结束后修改。");
    let cipher = retainCredentials ? prior.cipher : null;
    if (credentials !== undefined) {
      const { account, password, sdkConsent } = credentials ?? {};
      if (typeof account !== "string" || typeof password !== "string" || Boolean(account) !== Boolean(password))
        throw new Error("定时委托的账号与密码必须同时填写。");
      if ((sdkConsent !== undefined && typeof sdkConsent !== "boolean") || (sdkConsent && !account.trim()))
        throw new Error("仅密码登录的委托可授权官服登录协议。");
      // Replacing this account also replaces its grant. Keep the grant inside
      // the same encrypted plan record as the password, including across restart.
      cipher = account ? this.vault.seal(sdkConsent === true ? { account, password, sdkConsent } : { account, password }) : null;
    }
    const enabled = (editExisting || retainCredentials) ? prior.enabled : true;
    if (enabled) this.canEnable(id);
    const row = { id, label: label.trim(), time, enabled, preset, cipher,
      eligibleFrom: prior?.enabled && prior.time === time ? prior.eligibleFrom : now,
      lastRun: prior?.lastRun ?? null, retryInvalidated: !!prior?.lastRun };
    this.commit(prior ? rows.map(old => old.id === id ? row : old) : [...rows, row]);
    return this.list();
  }

  toggle(id, enabled) {
    const rows = this.load();
    const prior = rows.find(item => item.id === id);
    if (!prior || typeof enabled !== "boolean") throw new Error("定时委托或启用状态无效。");
    if (enabled) this.canEnable(id);
    if (prior.enabled !== enabled) this.commit(rows.map(row => row.id === id ? {
      ...row, enabled, eligibleFrom: this.clock(), retryInvalidated:!!row.lastRun,
    } : row));
    return this.list();
  }

  retime(id, time) {
    const rows = this.load();
    const prior = rows.find(item => item.id === id);
    if (!prior || typeof time !== "string" || !CLOCK.test(time)) throw new Error("请选择有效的委托和执行时间。");
    if (prior.time !== time) this.commit(rows.map(row => row.id === id ? {
      ...row, time, eligibleFrom: this.clock(), retryInvalidated:!!row.lastRun,
    } : row));
    return this.list();
  }

  remove(id) {
    const rows = this.load();
    if (!rows.some(row => row.id === id)) throw new Error("未找到这张定时委托。");
    if (this.active === id) throw new Error("此委托正在执行，请在结束后删除。");
    this.commit(rows.filter(row => row.id !== id));
    return this.list();
  }

  singleOrder(id) {
    const row = this.load().find(item => item.id === id);
    if (!row) throw new Error("原计划已不存在。");
    return {label:row.label,preset:structuredClone(row.preset), credentials:row.cipher ?
      this.vault.open(row.cipher) : {account:"",password:""}};
  }

  profileTemplate(id) {
    const row = this.load().find(item=>item.id === id);
    if (row?.preset?.mode !== "daily" || !row.cipher) throw new Error("请选择本机已保存密码的日常计划。");
    return {sourcePlanId:row.id,label:row.label,preset:structuredClone(row.preset),cipher:row.cipher};
  }

  start() {
    if (this.timer) return;
    let recovered = false, lastError = "";
    const poll = () => {
      try {
        if (!recovered) {
          const rows = this.load();
          if (rows.some(row => row.id !== this.active && row.lastRun?.state === "running")) {
            this.commit(rows.map(row => row.id !== this.active && row.lastRun?.state === "running" ? {
              ...row, lastRun: { ...row.lastRun, state: "interrupted", finishedAt: new Date(this.clock()).toISOString(),
                message: "执行器中途重启，结算待核对。本游戏日已保留本次执行记录。" },
            } : row));
          }
          recovered = true;
        }
        this.tick();
        lastError = "";
      } catch (error) {
        if (lastError !== error.message) console.error("定时委托：" + error.message);
        lastError = error.message;
      }
    };
    this.timer = setInterval(poll, 15000);
    this.timer.unref();
    poll();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  tick() {
    if (this.pendingFinish) this.persistFinish();
    if (this.active || this.busy()) return;
    const rows = this.load();
    const now = this.clock();
    const due = rows.filter(row => row.enabled).map(row => ({ row, slot: dueAt(row, now) }))
      .filter(({ slot }) => slot && slot.at <= now)
      .sort((a, b) => a.slot.at - b.slot.at);
    if (!due.length) return;
    const { row, slot } = due[0];
    this.dispatch(row,slot,now,row.lastRun?.day === slot.day && row.lastRun?.retryKind === "manual");
  }

  retry(id, kind = "manual") {
    if (this.active || this.pendingFinish || this.busy()) throw new Error("执行器正忙，无法补试。");
    const row = this.load().find(item=>item.id===id);
    const now = this.clock();
    const eligible = kind === "resume" ? resumePhases(row,now).length > 0 : safeLoginRetry(row,now);
    if (!eligible || row.lastRun.retryAt) throw new Error("此单无法安全补试或续办，或已安排执行。");
    const at = Math.ceil((now+MINUTE)/MINUTE)*MINUTE;
    if (occurrence(row.time,at).day !== row.lastRun.day) throw new Error("补试将跨过 04:00，已保留原单。");
    const lastRun = {...row.lastRun,retryKind:kind,retryAt:new Date(at).toISOString()};
    this.commit(this.load().map(item => item.id===id ? {...item,lastRun}:item));
    return this.list();
  }

  dispatch(row,slot,now,manualRetry = false) {
    const prior = row.lastRun?.day === slot.day ? row.lastRun : null;
    const lastRun = { day: slot.day, plannedAt: prior?.plannedAt || new Date(occurrence(row.time,now).at).toISOString(),
      attempts: (prior ? prior.attempts || 1 : 0) + 1,
      startedAt: new Date(now).toISOString(), state: "running", message: "正在执行本机定时委托。" };
    if (prior) {
      const {previousAttempts=[],...last} = prior;
      lastRun.previousAttempts = [...previousAttempts,last];
    }
    if (manualRetry) lastRun.source = "manualRetry";
    const resume = prior?.retryKind === "resume" ? resumeData(row,resumePhases(row,now)) : null;
    if (resume) lastRun.source = "resume";
    // Claim the game day durably before the worker can touch the game.
    this.commit(this.load().map(r => r.id === row.id ? { ...r, lastRun, retryInvalidated:false } : r));
    this.active = row.id;
    try {
      const credentials = row.cipher ? this.vault.open(row.cipher) : { account: "", password: "" };
      this.launch(structuredClone(row.preset), credentials, resume);
    } catch {
      this.finish({ state: "failed", message: "本机启动或凭据读取失败，请检查执行器并重新保存委托。" });
    }
  }

  checkpoint(status) {
    if (!this.active || this.pendingFinish || !(status?.limboProgress || status?.phases?.storyProgress || status?.phases?.silence)) return;
    const evidence = {message:status.message};
    for (const key of fields) if (status[key] !== undefined) evidence[key] = structuredClone(status[key]);
    this.commit(this.load().map(row => row.id === this.active ?
      {...row,lastRun:{...row.lastRun,...evidence}} : row));
  }

  finish(status) {
    if (!this.active) return;
    const current = this.load().find(row=>row.id===this.active);
    const prior = current.lastRun.source === "resume" && current.lastRun.previousAttempts?.at(-1);
    if (prior) {
      const priorWithHistory = {...prior,previousAttempts:current.lastRun.previousAttempts.slice(0,-1)};
      const steps = resumePhases({...current,lastRun:priorWithHistory}, Date.parse(current.lastRun.startedAt));
      const verified = steps.length && steps.every(key=>settled(status.phases?.[key])) &&
        status.phases?.login?.state === "done" && status.phases?.logout?.state === "done" &&
        (!current.preset.closeEmulator || status.phases?.closeEmulator?.state === "done");
      const review = checkedMaterialReview(prior,current.lastRun.previousAttempts,status.materialReview);
      const phases = {...prior.phases};
      let materials = prior.materialResults;
      if (review) {
        phases.material = {state:prior.completed>0 ? "done":"skipped",message:"已核对原单最后一次 " +
          review.stage + " 在入场前终止，活性 " + review.availableAP + "，单次需要 " + review.costAP +
          "。材料累计胜利 " + prior.completed + " 次。"};
        materials = materials.map(row => row.stage === review.stage && row.state === "unverified" ?
          {...row,state:"insufficient",originalState:"unverified",lastStageReading:{...row.lastStageReading,
            availableAP:review.availableAP,costAP:review.costAP}} : row);
      }
      for (const key of ["startEmulator","login",...steps]) {
        if (status.phases?.[key]) phases[key] = status.phases[key];
      }
      if (!status.phases?.login || status.phases.login.state === "running") {
        phases.login = {state:"unverified",message:"本次续办未确认登录。"};
      }
      const freeChecked = steps.includes("freeAnalysis") && status.phases?.freeAnalysis;
      status = {...status,analysisDay:prior.analysisDay,completed:prior.completed,extraCompleted:prior.extraCompleted,
        materialResults:materials,materialReview:review || prior.materialReview,limboCompleted:prior.limboCompleted,
          limboReceipts:prior.limboReceipts,limboProgress:prior.limboProgress,
          ...(prior.storyProgress ? {storyProgress:prior.storyProgress} : {}),
          ...(status.battleSpeed || prior.battleSpeed ? {battleSpeed:status.battleSpeed || prior.battleSpeed} : {}),
        freeBefore:prior.freeBefore,freeRemaining:freeChecked ? status.freeRemaining : prior.freeRemaining,
        freeUncertainEntry:freeChecked ? status.freeUncertainEntry : prior.freeUncertainEntry,
        freeCompleted:freeChecked ? Math.max(prior.freeCompleted,status.freeCompleted || 0) : prior.freeCompleted,phases};
      if (status.state === "done" && !verified) {
        status.state="incomplete"; status.message="续办未收到全部指定步骤的确认回执。";
      } else if (status.state === "done" && phases.material?.state === "unverified") {
        status.state="incomplete";
        status.message="续办步骤已完成。原单材料已核实胜利 " + prior.completed +
          " 次，最后一次未确认的结算仍保留待核对。";
      }
    }
    const state = FINAL.has(status.state) ? status.state : "failed";
    if (this.pendingFinish) return;
    this.pendingFinish = {
      finishedAt: new Date(this.clock()).toISOString(), state,
      completed: status.completed ?? 0, freeCompleted: status.freeCompleted ?? 0,
      message: String(status.message ?? "委托已结束。").slice(0, 320),
    };
    for (const key of fields) {
      if (status[key] !== undefined) this.pendingFinish[key] = structuredClone(status[key]);
    }
    if (!prior && state === "blocked" && status.retryBeforeStart === true &&
        !status.completed && !status.freeCompleted && !status.extraCompleted && !status.limboCompleted &&
        !status.limboReceipts?.length && !status.limboProgress && !status.phases?.limbo && !status.phases?.storyProgress && !status.storyProgress) {
      const row = this.load().find(row => row.id === this.active);
      const next = this.clock() + 5 * MINUTE;
      if (occurrence(row.time,next).day === row.lastRun.day) this.pendingFinish.retryAt = new Date(next).toISOString();
    }
    try { this.persistFinish(); }
    catch { console.error("定时委托回执暂未写入，将在下次检查时重试。"); }
    return status;
  }

  persistFinish() {
    this.commit(this.load().map(row => row.id !== this.active ? row : {
      ...row, lastRun: { ...row.lastRun, ...this.pendingFinish },
    }));
    this.pendingFinish = null;
    this.active = null;
  }
}

module.exports = { Scheduler, occurrence, dueAt, following, windowsVault, replaceFile };
