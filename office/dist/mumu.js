"use strict";

const $ = id => document.getElementById(id);
const local = location.origin === "http://127.0.0.1:4799";
const phaseNames = { startEmulator:"启动 MuMu", login:"登录与签到", chapterOne:"常驻主线第一章", exploration:"当期活动探索", storyProgress:"当期主线", freeAnalysis:"意志解析 07", material:"材料巡回",
  wilderness:"荒原产出", limbo:"深眠域", extra:"附加关卡", tasks:"每日与每周活跃", dailyTasks:"每日活跃", weeklyTasks:"每周活跃",
  dreamWeekly:"人工梦游周奖", revelry:"吼吼狂欢夜", jukebox:"吼吼点唱机", focus:"专注嘉奖", mailbox:"邮箱附件", logout:"退出游戏", closeEmulator:"关闭 MuMu" };
const stateNames = { idle:"待执行", ready:"已连接", checking:"检查中", starting:"正在启动", running:"执行中",
  stopped:"已停止", stopping:"停止中", closing:"正在关闭 MuMu", failed:"失败", incomplete:"未全部完成", blocked:"执行受阻",
  done:"已完成", skipped:"已跳过", unverified:"待核实", pending:"待执行", interrupted:"上次执行中断", manual:"待手动" };
const busyStates = new Set(["checking","starting","running","stopping","closing"]);
const fmt = new Intl.DateTimeFormat("zh-CN", { timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hour12:false });
const stamp = value => value && Number.isFinite(Date.parse(value)) ? fmt.format(new Date(value)) : "—";
const elem = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = String(text);
  if (cls) el.className = cls;
  return el;
};
function notice(text) { $("notice").textContent = text; $("notice").hidden = !text; }
function clearCredentials() {
  $("account").value = $("password").value = "";
  $("sdk-consent").checked = false;
}

function readIncoming(hash) {
  const query = new URLSearchParams(hash.slice(1));
  if (!query.has("order") && !query.has("mode")) return null;
  let entry;
  if (query.has("order")) {
    entry = JSON.parse(query.get("order"));
  } else {
    const run = {mode:query.get("mode"), count:Number(query.get("count")), candy:["true","1"].includes(query.get("candy"))};
    for (const key of ["stage","targetId","difficulty","budget"]) if (query.has(key)) run[key] = query.get(key);
    entry = { run, label:"单次委托", frequency:"once", time:"12:00" };
  }
  if (!entry || !["once","daily"].includes(entry.frequency)) throw new Error();
  const run = CommissionPreset.normalize(entry.run);
  const time = entry.time ?? "12:00";
  if (!run || !CommissionPreset.validTime(time) || (entry.frequency === "daily" && !CommissionPreset.canSchedule(run))) throw new Error();
  if (entry.id !== undefined && (typeof entry.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(entry.id))) throw new Error();
  return { id:entry.id || crypto.randomUUID(), label:typeof entry.label === "string" && entry.label.trim() ? entry.label.trim().slice(0,80) : "游戏委托",
    frequency:entry.frequency, time, run };
}

// Old hosted console bookmarks forward to the same workbench as the home page.
// Only an explicitly opened, validated draft travels to the local preview.
function forwardHostedBookmark() {
  let destination = "./";
  try {
    const draft = readIncoming(location.hash);
    if (draft) destination = "http://127.0.0.1:4799/#" + new URLSearchParams({order:JSON.stringify(draft)});
  } catch { /* Invalid or obsolete drafts return to the site entry. */ }
  location.replace(destination);
}

function limboSummary(limbo) {
  if (!limbo?.enabled) return "";
  const range = (from, to) => from === to ? "EX-" + from : "EX-" + from + " 至 EX-" + to;
  const bounds = [];
  if (limbo.testFloor) {
    const floor = "EX-" + limbo.testFloor;
    bounds.push("仅重新挑战 " + floor + "。优先使用游戏内重新挑战。若需重置进度，仅允许重置 " + floor + "，影响范围不明确时停止");
  } else {
    if (limbo.manualFrom > 1) bounds.push(range(1,limbo.manualFrom - 1) + " 核对进度后自动挑战");
    if (limbo.manualFrom < 8) bounds.push(range(limbo.manualFrom,7) + " 手动接手");
  }
  return "深眠域 · " + bounds.join("，") + "。上半场使用第一编队，下半场使用第二编队。";
}

function outline(run) {
  const rows = [];
  if (run.mode === "daily") {
    if (run.storyProgress) rows.push("登录并处理签到。","当期主线 · 先推进故事、意外、艰难及本期探索，核对末关奖励。","核对当日两次免费意志解析 07。游戏日从北京时间 04:00 开始。");
    else rows.push("登录并处理签到，核对当日两次免费意志解析 07。游戏日从北京时间 04:00 开始。");
    if (run.targetIds?.length) {
      const stages = run.targetIds.map(id => TimekeeperPicker.get(id).label).join(" → ");
      const budget = run.budget === "all" ? "刷完现有活性" : "本次合计最多 " + run.count + " 关";
      rows.push(stages + "。每个目标刷 1 次后轮换，" + budget + "。");
    } else if (TimekeeperPicker.get(run.targetId)?.kind === "analysis") {
      rows.push("该委托的材料目标与免费解析共用两次额度。");
    } else {
      rows.push(CommissionPreset.describe(run) + " · " + (run.budget === "all" ? "刷完现有活性" : "最多 " + run.count + " 次"));
    }
    if (run.extra) rows.push("附加关卡 · " + CommissionPreset.describe(run.extra) + "，最多 " + run.extra.count + " 次。");
    rows.push("收取荒原产出。");
    if (run.limbo?.enabled) rows.push(limboSummary(run.limbo));
    rows.push("检查每日、每周活跃和人工梦游周奖，再领取吼吼狂欢夜、点唱机及专注嘉奖奖励。");
    rows.push("检查邮箱，批量领取附件并核对剩余未读邮件。");
  } else if (run.mode === "limbo") rows.push("登录官服并进入深眠域。",limboSummary(run.limbo));
  else if (run.mode === "chapterOne") rows.push("登录官服，从当前进度推进第一章「在我们的时代里」。",
    "跳过可跳过的过场，推进对话和新手指引。挑战只用现有活性，核对末关通关标记。","进入战斗后核对二倍速。");
  else if (run.mode === "lucidscape") rows.push("依次检查四个醒梦片段，上半使用第一编队，下半使用第二编队，核对本层与首通酬劳后返回首页。");
  else if (run.mode === "exploration") rows.push("沿用 MuMu 当前已登录的官服账号，核对当期十个探索关卡。",
    "逐关核对星标，挑战未通关的探索关卡，战斗使用二倍速。仅使用现有活性。",
    "末关通关后核对活动奖励，保留当前账号。");
  else if (run.mode !== "silence") rows.push(CommissionPreset.describe(run) + " · " + run.count + " 次");
  if (run.mode === "silence" || run.silence) rows.push("按当前难度使用管钟演绎一局，在评分结算或旅途总结页核对结果。");
  if (["daily","limbo","silence"].includes(run.mode)) rows.push("进入战斗后将核对并使用二倍速。游戏内直接复现时，记录复现结果。");
  if (run.closeEmulator) rows.push("委托完成后关闭本次使用的 MuMu 实例，并核对关闭结果。");
  return rows;
}

function targetName(row) {
  return TimekeeperPicker.get(row.id)?.label || row.stage || "材料";
}

function visibleMessage(state, message) {
  if (state === "running" && typeof message === "string" &&
      /^画面中未找到 Combat\/MainStoryChapter_\d+\.png，向前翻页查找[。]?$/u.test(message.trim())) return "正在查找目标关卡";
  return message;
}

function receiptMessage(state) {
  const message = visibleMessage(state.state,state.message);
  const phases = state.phases || {};
  if (typeof message === "string" && ["failed","unverified"].includes(phases.login?.state) &&
      !phases.freeAnalysis && !phases.material) {
    return message.replace(/^免费意志解析结算 0 次，材料关卡结算 0 次。\s*/u,"") || phases.login.message;
  }
  return message;
}

phaseNames.silence="无声综合征"; phaseNames.silenceReturn="演绎后返回首页";
phaseNames.lucidscape="醒梦域挑战"; phaseNames.lucidRewards="首通酬劳";
for (let i=1;i<=4;i++) {
  phaseNames[`lucid${i}`]=`醒梦片段 ${i}`;
  for (const half of [1,2]) phaseNames[`lucid${i}h${half}`]=`片段 ${i} · 第 ${half} 战`;
}
const needsReview = new Set(["failed","incomplete","blocked","interrupted","stopped"]);
function receiptPhases(preset, phases) {
  let keys;
  if (preset?.mode === "daily") {
    keys = [...(phases.startEmulator ? ["startEmulator"] : []),"login",...(preset.storyProgress ? ["storyProgress"] : []),"freeAnalysis","material",...(preset.extra ? ["extra"] : []),"wilderness",
      ...(preset.limbo?.enabled ? ["limbo"] : []),"dailyTasks","weeklyTasks",...(phases.dreamWeekly ? ["dreamWeekly"] : []),
      ...(phases.revelry ? ["revelry"] : []),"jukebox","focus",...(phases.mailbox ? ["mailbox"] : []),...(preset.silence ? ["silence","silenceReturn"] : []),"logout",
      ...(preset.closeEmulator ? ["closeEmulator"] : [])];
    if (phases.tasks && !phases.dailyTasks && !phases.weeklyTasks) keys.splice(keys.indexOf("dailyTasks"),2,"tasks");
  } else if (preset?.mode === "silence") {
    keys=[...(phases.startEmulator ? ["startEmulator"] : []),"login","silence","silenceReturn","logout",...(preset.closeEmulator ? ["closeEmulator"] : [])];
  } else if (preset?.mode === "lucidscape") {
    keys=[...(phases.startEmulator ? ["startEmulator"] : []),"login","lucidscape",...[1,2,3,4].flatMap(i=>[`lucid${i}`,...[`lucid${i}h1`,`lucid${i}h2`].filter(k=>phases[k])]),"lucidRewards"];
  } else if (preset?.mode === "exploration") {
    keys = ["exploration"];
  } else if (preset?.mode === "chapterOne") {
    keys = [...(phases.startEmulator ? ["startEmulator"] : []),"login","chapterOne","logout",...(preset.closeEmulator ? ["closeEmulator"] : [])];
  } else if (preset?.mode === "limbo") {
    keys = [...(phases.startEmulator ? ["startEmulator"] : []),"login","limbo","logout",...(preset.closeEmulator ? ["closeEmulator"] : [])];
  } else keys = Object.keys(phaseNames).filter(key => phases[key]);
  return keys;
}

let liveDisclosure;
function receipt(state, preset, compact = false) {
  const panel = elem("div",undefined,"receipt-content");
  const phases = state.phases || {};
  const keys = receiptPhases(preset,phases);
  const reviewing = needsReview.has(state.state);
  const activePhase = [...keys].reverse().find(key=>phases[key]?.state === "running");
  const current = state.state === "closing" ? "closeEmulator" : activePhase;
  const summary = [stateNames[state.state] || state.state];
  if (state.executionLabel) summary.push("本次委托 · " + state.executionLabel);
  if (state.queueProgress) {
    const {index,count,label} = state.queueProgress;
    summary.push("队列账号 " + index + "/" + count + " · " + label);
  }
  if (current && busyStates.has(state.state)) summary.push("当前步骤 · " + phaseNames[current]);
  if (state.finishedAt) summary.push("结束于 " + stamp(state.finishedAt) + "（北京时间）");
  else if (state.startedAt) summary.push("开始于 " + stamp(state.startedAt) + "（北京时间）");
  panel.append(elem("p",summary.join("　"),"receipt-status"));
  let detailsBody = panel;
  if (compact) {
    const details = elem("details",undefined,"receipt-disclosure");
    details.open = Boolean(liveDisclosure?.open);
    details.append(elem("summary","查看执行明细"));
    liveDisclosure = details;
    panel.append(details); detailsBody = details;
  }
  const list = elem("ul",undefined,"receipt-lines");
  const append = text => list.append(elem("li", text));
  if (["daily","limbo","silence","chapterOne","exploration","lucidscape"].includes(preset?.mode) || state.battleSpeed) {
    const speed = state.battleSpeed;
    const label = {verified:"战斗画面已核实二倍速",direct:"游戏内直接复现"}[speed?.state] || "二倍速待核对";
    append(["战斗速度",label,typeof speed?.message === "string" ? speed.message : ""].filter(Boolean).join(" · "));
  }
  const targets = preset?.targets || (preset?.target ? [preset.target] : []);
  if (targets.length) append("委托目标 · " + targets.map(targetName).join(" → "));
  if (preset?.mode === "daily") append("材料预算 · " + (preset.budget === "all" ? "刷完现有活性" : "合计最多 " + preset.count + " 次"));
  if (state.analysisDay || state.day) append("游戏日 " + (state.analysisDay || state.day));
  if (preset?.mode === "daily" || state.freeCompleted > 0) {
    const known = Number.isInteger(state.freeCompleted) && (state.freeCompleted > 0 ||
      ["done","skipped"].includes(phases.freeAnalysis?.state));
    const counters = [known ? "免费意志解析已结算 " + state.freeCompleted + " 次" : "免费意志解析结算次数待核对"];
    if (Number.isInteger(state.freeBefore)) counters.push("入场剩余 " + state.freeBefore + " 次");
    if (Number.isInteger(state.freeRemaining)) counters.push("结束剩余 " + state.freeRemaining + " 次");
    append(counters.join(" · "));
  }
  if (preset?.mode === "lucidscape") {
    const floors = [1,2,3,4].filter(i=>phases[`lucid${i}`]?.state==="done").length;
    const wins = Object.entries(phases).filter(([key,phase])=>/^lucid[1-4]h[12]$/.test(key) && phase.state==="done").length;
    append(`已核实通关片段 ${floors}/4 · 本单新增胜场 ${wins}`);
    append(phases.lucidRewards?.state==="done" ? phases.lucidRewards.message : "首通酬劳待核对");
  } else if (preset?.mode === "exploration") {
    const p = state.storyProgress;
    if (Array.isArray(p?.confirmedExplorationStages)) {
      const stages = p.confirmedExplorationStages;
      append("已核实探索通关 " + stages.length + "/10" + (stages.length ? " · " + stages.join("、") : ""));
      if (p.recoveredVictoryStage) append("已核对原战斗胜利结算 · 探索 " + p.recoveredVictoryStage);
      if (!preset.reviewStage) append("本次确认战斗胜利 " + p.exploreWins + " 场");
      append("末关奖励" + (p.rewardsChecked ? "已核对，已确认发奖 " + p.rewards + " 次" : "待核对"));
      if (p.lastStage) append("最近关卡 · " + p.lastStage);
    } else append("探索通关进度待核对");
  } else if (preset?.mode === "chapterOne") {
    const p = state.chapterProgress;
    if (p?.chapter === 1 && Array.isArray(p.confirmedStages)) {
      append("第一章已核实通关 " + p.confirmedStages.length + " 关" + (p.confirmedStages.length ? " · " + p.confirmedStages.join("、") : ""));
      if (Number.isInteger(p.wins)) append("本次战斗胜利 " + p.wins + " 场");
      if (Number.isInteger(p.dialogs)) append("本次剧情交互 " + p.dialogs + " 次");
      if (p.lastStage) append("最近核对关卡 · " + p.lastStage);
    } else append("第一章通关进度待核对");
  } else if (preset?.mode && !["silence","limbo"].includes(preset.mode)) {
    const known = Number.isInteger(state.completed) && (state.completed > 0 || ["done","skipped"].includes(phases.material?.state) ||
      (preset.mode !== "daily" && state.state === "done"));
    append(known ? "目标关卡已核对结算 " + state.completed + " 次" : "目标关卡结算次数待核对");
  }
  if (Array.isArray(state.materialResults)) {
    for (const row of state.materialResults) {
      const fields = [targetName(row)];
      const screen = row.lastStageReading;
      if (screen?.title) fields.push("游戏读数 " + [screen.chapter && screen.episode ? screen.chapter+"-"+screen.episode : "", screen.title, screen.difficulty].filter(Boolean).join(" "));
      if (Number.isInteger(screen?.availableAP) && Number.isInteger(screen.costAP)) {
        fields.push("关卡页活性 " + screen.availableAP + "，单次需 " + screen.costAP);
      }
      if (Number.isInteger(row.completed) && row.completed > 0) fields.push("已核对胜利 " + row.completed + " 次，回执未记录掉落明细");
      if (row.state === "insufficient") fields.push("活性不足，本轮未入场");
      if (row.state === "locked") fields.push("关卡未解锁");
      if (row.state === "unverified") fields.push("结算待核实");
      if (row.state === "running") fields.push("本轮结算待核对");
      if (row.state === "ready") fields.push("待轮刷");
      append(fields.join(" · "));
    }
  }
  const review = state.materialReview;
  const reviewed = review?.noEntry === true && state.materialResults?.find(row=>row.stage === review.stage);
  if (reviewed && Number.isInteger(review.availableAP) && review.availableAP >= 0 &&
      Number.isInteger(review.costAP) && review.costAP > review.availableAP) {
    append("历史入场复核 · " + targetName(reviewed) + " · " + stamp(review.observedAt) +
      "（北京时间）活性 " + review.availableAP + "，入场需 " + review.costAP + "。最后一次尝试未入场，未增加胜利次数。");
  }
  if (preset?.storyProgress) {
    const p=state.storyProgress;
    append(p ? "当期主线 · 故事挑战胜利 " + p.storyWins + " 场，探索胜利 " + p.exploreWins + " 场，已过剧情 " + p.storyScenes +
      " 段，已确认发奖回执 " + p.rewards + " 次" + (p.lastStage ? " · 最近关卡 " + p.lastStage : "") : "当期主线进度待核对");
  }
  if (preset?.extra || state.extraCompleted > 0) append(state.extraCompleted > 0 || (Number.isInteger(state.extraCompleted) && ["done","skipped"].includes(phases.extra?.state)) ?
    "附加关卡已结算 " + state.extraCompleted + " 次" : "附加关卡结算次数待核对");
  if (preset?.limbo?.enabled || state.limboCompleted > 0 || state.limboProgress) {
    const half = n => ({1:"上半场",2:"下半场"})[n] || "";
    const known = state.limboCompleted > 0 || (Number.isInteger(state.limboCompleted) && ["done","skipped"].includes(phases.limbo?.state));
    append(known ? "深眠域本次已核对胜利 " + state.limboCompleted + " 场" : "深眠域本次胜利场数待核对");
    for (const item of state.limboReceipts || []) {
      const team = ({1:"第一编队",2:"第二编队"})[item.team] || "编队待核实";
      append(["EX-" + item.floor,half(item.half),team,"胜利已确认"].filter(Boolean).join(" · "));
    }
    const p = state.limboProgress;
    if (p) {
      const reasons = {inspecting:"正在核对进度",entering:"已核实指定编队，正在提交入场",battling:"已进入战斗，正在等待结算",
        victory:"已核对胜利",complete:"已核对游戏通关进度",manual:"手动接手",
        locked:"尚未解锁",defeat:"战斗未胜利",team:"编队待核实",pending:"挑战结果待核实",unknown:"画面待核实",
        reset_check:"正在核对重置范围",reset_pending:"已提交重置，结果待核实",reset:"已核实所选星球进度已重置"};
      append([p.floor && "EX-" + p.floor, half(p.half), reasons[p.reason] || "进度待核实",
        Number.isInteger(p.stars) ? "已识别 " + p.stars + " 星" : ""].filter(Boolean).join(" · "));
    }
  }
  detailsBody.append(list);
  if (reviewing) {
    const failedToStart = ["failed","blocked","unverified"].includes(phases.startEmulator?.state) &&
      !phases.login && !state.queueProgress;
    const settled = keys.filter(key=>["done","skipped"].includes(phases[key]?.state));
    const last = settled.filter(key=>phases[key].state==="done").at(-1);
    const review = elem("div",undefined,"receipt-review");
    review.append(elem("strong",last ? "最后完成步骤 · " + phaseNames[last] : "尚无已完成步骤的回执"));
    if (settled.length) review.append(elem("p","本单无需重做 · " + settled.map(key=>phaseNames[key]).join("、")));
    const unresolved = keys.filter(key=>!settled.includes(key)).map(key=>phaseNames[key]);
    if (unresolved.length) review.append(elem("p","待核对 · " + unresolved.join("、")));
    if (failedToStart && !preset?.scheduled && !state.day && !state.retryAt) review.append(elem("p","游戏任务尚未开始。请按启动回执中的提示检查 MuMu 实例，再提交委托。"));
    else if (state.canResumeLimbo === true && preset?.mode === "limbo") review.append(elem("p","请保留原号的深眠界面，使用上方「从当前现场继续深眠」核对本单剩余半场。"));
    else if (state.retryAt) review.append(elem("p","下次处理 · " + stamp(state.retryAt) + "（北京时间）"));
    else review.append(elem("p","先核对下方分项回执。定时委托有可安全续办的项目时，请在原计划中操作。"));
    detailsBody.append(review);
  }
  if (keys.length) {
    const details = elem("details",undefined,"receipt-steps");
    details.open = reviewing || busyStates.has(state.state);
    details.append(elem("summary","分项回执"));
    const steps = elem("ol",undefined,"receipt-lines");
    for (const key of keys) {
      const phase = phases[key], step = phase?.state;
      const label = step === "skipped" ? "无需操作" :
        key === "startEmulator" && ["blocked","failed","unverified"].includes(step) ? "未能就绪" :
        key === "limbo" && step === "manual" ? "手动接手" :
        key === "limbo" && step === "unverified" ? "待核实" :
        step === "done" ? (["material","extra","freeAnalysis","limbo"].includes(key) ? "已结算" : "已完成") :
        step === "running" && busyStates.has(state.state) ? "正在执行" : "待处理";
      const phaseMessage = step === "running" ? visibleMessage(state.state,phase.message) : phase?.message;
      steps.append(elem("li",phaseNames[key] + " · " + label + (phaseMessage ? " · " + phaseMessage : "")));
    }
    details.append(steps); detailsBody.append(details);
  }
  if (receiptMessage(state) !== state.message) {
    const details = elem("details");
    details.append(elem("summary","技术详情"),elem("p",state.message));
    detailsBody.append(details);
  }
  return panel;
}

let incoming, token, status = {state:"idle", message:"正在连接执行器…"};
let submitting = false, syncing = false, serial = 0, scheduleSignature = "", liveSignature = "";
let saved = false;
let consentCapable = false;
let canEditSchedules = false;
let canCloseEmulator = false;
let canRetestLimbo = false;
let canProgressStory = false;
let canPlayChapterOne = false;
let canExplore = false;
let canSilence = false;
let canLucid = false;
let canWakeManual = false;
let canRunSaved = false;
let savedLogins = [], selectedLoginTouched = false;
let editingPlan = null;
let localDraftOrder = false;
let workspaceView = "overview";
let linkedScheduleId = null;
let knownScheduleIds = null;
let localTargets = [TimekeeperPicker.initial.id];

function drawLocalMaterials(keepIndex) {
  const container = $("local-materials");
  const rows = localTargets.map((id, i) => {
    if (i === keepIndex) return container.children[i];
    const field = elem("fieldset", undefined, "local-material-row");
    field.append(elem("legend", "材料 " + (i + 1)));
    const picker = elem("div", undefined, "inline-fields");
    for (const [name, attr] of [["仓库材料或资源","material"],["获取关卡","materialStage"]]) {
      const label = elem("label", name), select = elem("select");
      select.dataset[attr] = "";
      label.append(select); picker.append(label);
    }
    const others = new Set(localTargets.filter((_, j) => i !== j).map(id => TimekeeperPicker.get(id).material));
    TimekeeperPicker.mount(picker, id, row => {
      const materialChanged = TimekeeperPicker.get(localTargets[i]).material !== row.material;
      localTargets[i] = row.id; setDraftFields();
      if (materialChanged) drawLocalMaterials(i);
    },
      row => (row.kind !== "analysis" || (id === row.id && localTargets.length === 1)) &&
        !others.has(row.material));
    field.append(picker);
    if (localTargets.length > 1) field.append(actionButton("移除材料 " + (i + 1), () => {
      localTargets.splice(i, 1); drawLocalMaterials();
    }));
    return field;
  });
  if (keepIndex === undefined) container.replaceChildren(...rows);
  else rows.forEach((row,i)=>{ if (i !== keepIndex) container.replaceChild(row,container.children[i]); });
  $("add-local-material").hidden = !localTargets.length || localTargets.length >= 3 || TimekeeperPicker.get(localTargets[0])?.kind === "analysis";
}

function updateStageFields(standalone, daily, preferred) {
  const enabled = standalone || (daily && $("local-extra").checked);
  $("local-extra-row").hidden = !daily;
  $("local-stage-fields").hidden = !enabled;
  const kind = $("local-stage-kind"), choice = $("local-stage-choice"), count = $("local-stage-count");
  kind.disabled = choice.disabled = count.disabled = !enabled;
  if (!enabled) return;
  const key = kind.value + (standalone ? "-single" : "-extra");
  if (choice.dataset.key !== key) {
    const previous = choice.value;
    const choices = CommissionPreset.stageChoices(kind.value, !standalone);
    choice.replaceChildren(...choices.map(([value,name]) => new Option(name,value)));
    const initial = kind.value === "target" ? TimekeeperPicker.initial.id : kind.value === "mainline" ? "13-20E" : "故事";
    choice.value = choices.some(([id]) => id === previous) ? previous : initial;
    choice.dataset.key = key;
  }
  if (preferred !== undefined) choice.value = preferred;
  const event = ["current","rerun"].includes(kind.value);
  $("local-stage-label").textContent = event ? "活动难度" : "关卡";
  const analysis = kind.value === "target" && TimekeeperPicker.get(choice.value)?.kind === "analysis";
  count.max = analysis ? "2" : "999";
  $("local-stage-hint").textContent = [
    event ? "活动关卡由执行器按所选难度定位。" : "",
    analysis ? "仅用当天剩余的免费次数，最多两次。" : "",
    daily ? "追加关卡使用材料轮刷后剩余的活性。" : ""
  ].filter(Boolean).join("");
  $("local-stage-hint").hidden = !$("local-stage-hint").textContent;
}

function stageDraft() {
  const mode = $("local-stage-kind").value, choice = $("local-stage-choice").value;
  const selection = mode === "target" ? {targetId:choice} : mode === "mainline" ? {stage:choice} : {difficulty:choice};
  return {mode,...selection,count:Number($("local-stage-count").value),candy:false};
}

function setDraftFields() {
  const limboOnly = $("local-mode").value === "limbo";
  const chapter = $("local-mode").value === "chapterOne";
  const lucid = $("local-mode").value === "lucidscape";
  const exploration = $("local-mode").value === "exploration";
  const standalone = $("local-mode").value === "stage", materialRun = $("local-mode").value === "daily";
  const hasLimbo = limboOnly || (materialRun && $("local-limbo").checked);
  const analysisOnly = TimekeeperPicker.get(localTargets[0])?.kind === "analysis";
  if (analysisOnly) { $("local-budget").value = "count"; $("local-count").value = "2"; }
  const onceOnly = standalone || chapter || exploration || lucid;
  if (onceOnly) $("local-frequency").value = "once";
  const cap = $("local-budget").value === "count", daily = $("local-frequency").value === "daily";
  $("builder-title").textContent = editingPlan ? "编辑每日计划" : "新建委托";
  $("builder-hint").textContent = $("local-mode").value === "silence" ? "按当前难度、管钟配器执行一局。已有未结束演绎时会保留现场。" : lucid ? "第一、第二编队分别挑战两个半场，逐层核对酬劳。" : exploration ? "使用当前官服账号，逐关核对当期探索的通关星标和末关奖励。" : chapter ? "单次推进「在我们的时代里」，跳过过场并核对通关进度。仅消耗现有活性。" : standalone ? "使用已登录的游戏主界面，按指定次数刷关。仅消耗现有活性。" :
    limboOnly ? "仅执行深眠域挑战。选择手动接手的起点和执行时间。" : "按顺序轮刷 1–3 种材料，每关一次。仅消耗现有活性。";
  $("local-mode").disabled = Boolean(editingPlan);
  $("local-frequency-row").hidden = onceOnly;
  $("local-frequency").disabled = Boolean(editingPlan) || onceOnly;
  $("local-budget-row").hidden = $("local-material-section").hidden = !materialRun;
  $("local-budget").disabled = !materialRun || analysisOnly;
  $("local-limbo").disabled = $("local-limbo-row").hidden = !materialRun;
  $("local-silence").disabled = $("local-silence-row").hidden = !materialRun;
  $("local-story").disabled = $("local-story-row").hidden = !materialRun;
  $("local-close-row").hidden = standalone || exploration || lucid;
  $("local-close").disabled = standalone || exploration || lucid || (!canCloseEmulator && !$("local-close").checked);
  $("local-close-hint").hidden = standalone || exploration || lucid || canCloseEmulator;
  $("local-close-hint").textContent = token ? "当前执行器尚不支持此选项。请使用新版独立启动器。" : "正在检查本机执行器版本…";
  $("local-limit").hidden = !cap;
  $("local-count").disabled = !cap || !materialRun || analysisOnly;
  $("local-time").disabled = $("local-timing").hidden = !daily;
  $("local-from").disabled = $("local-boundary").hidden = !hasLimbo;
  const manualFrom = Number($("local-from").value);
  const retest = $("local-retest"), allowRetest = limboOnly && !daily && manualFrom > 1;
  if (retest.children.length !== manualFrom) {
    const previous = retest.value;
    retest.replaceChildren(new Option("沿用本期进度",""),...Array.from({length:manualFrom - 1},(_,i) =>
      new Option("重新挑战 EX-" + (i + 1),String(i + 1))));
    retest.value = Number(previous) < manualFrom ? previous : "";
  }
  if (!allowRetest) retest.value = "";
  retest.disabled = $("local-retest-row").hidden = !allowRetest;
  $("local-limbo-hint").hidden = !hasLimbo;
  if (hasLimbo) $("local-limbo-hint").textContent = limboSummary({enabled:true,manualFrom,testFloor:Number(retest.value)});
  updateStageFields(standalone, materialRun);
}

function resetDraft() {
  editingPlan = null;
  linkedScheduleId = null;
  localTargets = [TimekeeperPicker.initial.id];
  $("local-mode").value = "daily";
  $("local-retest").value = "";
  $("local-extra").checked = false;
  $("local-stage-kind").value = "target";
  $("local-stage-choice").value = "";
  delete $("local-stage-choice").dataset.key;
  $("local-stage-count").value = "1";
  $("local-budget").value = "all";
  $("local-count").value = "1";
  $("local-frequency").value = "once";
  $("local-time").value = "12:00";
  $("local-silence").checked = false;
  $("local-limbo").checked = false;
  $("local-story").checked = false;
  $("local-close").checked = false;
  $("local-from").replaceChildren(...Array.from({length:8}, (_,i) =>
    new Option(i === 7 ? "允许挑战全部七个星球" : "从 EX-" + (i + 1) + " 起手动", String(i + 1))));
  $("local-from").value = "5";
  setDraftFields();
  drawLocalMaterials();
}

function planRun(preset) {
  if (!preset) return null;
  const run = {...preset};
  if (preset.target) run.targetId = preset.target.id;
  if (preset.targets) run.targetIds = preset.targets.map(t => t.id);
  if (preset.extra) {
    run.extra = planRun(preset.extra);
    if (!run.extra) return null;
  }
  return CommissionPreset.normalize(run);
}

function loadDraftRun(run, frequency, time) {
  const standalone = !["daily","limbo","silence","chapterOne","exploration","lucidscape"].includes(run.mode);
  $("local-mode").value = standalone ? "stage" : run.mode;
  localTargets = run.mode === "daily" ? [...(run.targetIds || [run.targetId])] : [TimekeeperPicker.initial.id];
  $("local-frequency").value = frequency;
  $("local-time").value = time;
  $("local-budget").value = run.budget ?? "count";
  $("local-count").value = String(run.budget === "all" ? 1 : run.count ?? 1);
  $("local-silence").checked = run.silence === true;
  $("local-limbo").checked = Boolean(run.limbo?.enabled);
  $("local-story").checked = run.storyProgress === true;
  $("local-close").checked = run.closeEmulator === true;
  $("local-from").value = String(run.limbo?.manualFrom ?? 5);
  const challenge = standalone ? run : run.extra;
  $("local-extra").checked = Boolean(run.extra);
  if (challenge) {
    $("local-stage-kind").value = challenge.mode;
    $("local-stage-count").value = String(challenge.count);
    updateStageFields(standalone, !standalone, challenge.targetId ?? challenge.stage ?? challenge.difficulty);
  }
  setDraftFields(); drawLocalMaterials();
  if (run.limbo?.testFloor) {
    $("local-retest").value = String(run.limbo.testFloor);
    setDraftFields();
  }
}

function editPlan(row) {
  if (!local || !canEditSchedules || submitting) return;
  const run = planRun(row.preset);
  if (!run) { notice("此计划的关卡目录已变更，请先核对原计划。"); return; }
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  resetDraft();
  editingPlan = {id:row.id,label:row.label,run,loginMethod:row.loginMethod};
  loadDraftRun(run, "daily", row.time);
  notice(""); presentOrder(null);
  $("builder-title").focus();
}

function showWorkspace(view) {
  workspaceView = view;
  const overview = view === "overview";
  $("receipt-panel").hidden = !overview;
  $("schedules-panel").hidden = !overview || !local;
  $("additional-tools").hidden = !overview || !local;
  if (!overview && $("queue-panel").open) $("queue-panel").open = false;
  $("new-local-order").hidden = !local || !overview;
  $("return-overview").hidden = overview || !local;
  $("local-builder").hidden = view !== "draft";
  $("incoming").hidden = view !== "preview";
}
function showOverview() {
  clearCredentials();
  incoming = null;
  localDraftOrder = false;
  editingPlan = null;
  linkedScheduleId = null;
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  showWorkspace("overview");
  render();
}
function presentOrder(entry, fromDraft = false) {
  clearCredentials();
  saved = false;
  localDraftOrder = fromDraft;
  incoming = entry;
  showWorkspace(incoming ? "preview" : "draft");
  if (incoming) {
    selectedLoginTouched = false;
    $("incoming-title").textContent = incoming.label;
    $("frequency").textContent = incoming.frequency === "daily" ? "每日 " + incoming.time + " · 北京时间" : "单次执行";
    $("retest-confirm").checked = false;
    const retain = Boolean(editingPlan && fromDraft && editingPlan.loginMethod === "password");
    $("saved-login").disabled = $("saved-login").hidden = !retain;
    $("login-method").value = retain ? "retain" : "session";
    $("login-source").value = savedLogins.length === 1 ? savedLogins[0].source + ":" + savedLogins[0].id : "";
    $("order-details").replaceChildren(...outline(incoming.run).map(line => elem("li",line)));
  }
  render();
}

function showOrder() {
  if (editingPlan) resetDraft();
  let order = null;
  try { order = readIncoming(location.hash); }
  catch { notice("这张委托的关卡或时间无效。请重新生成委托。"); }
  if (order && local) {
    resetDraft();
    loadDraftRun(order.run,order.frequency,order.time);
    if (order.frequency === "daily") linkedScheduleId = order.id;
    presentOrder(order,true);
  } else if (order) presentOrder(order);
  else if (local && ["#new","#configure"].includes(location.hash)) { resetDraft(); presentOrder(null); }
  else showOverview();
}

function render() {
  const working = busyStates.has(status.state);
  $("schedules").inert = !local || !token || submitting;
  $("check").disabled = !token || submitting || working;
  const canResume = local && !working && status.preset?.mode === "limbo" && status.canResumeLimbo === true &&
    typeof status.limboResumeId === "string" && status.limboResumeId.length > 0;
  $("resume-limbo").hidden = !canResume;
  $("resume-limbo").disabled = !canResume || !token || submitting;
  const canReview = local && !working && Number.isInteger(status.reviewExplorationStage);
  $("review-exploration").hidden = !canReview;
  $("review-exploration").disabled = !canReview || !token || submitting;
  $("copy-receipt").hidden = !local || working || !status.preset || !status.finishedAt;
  $("copy-receipt").disabled = submitting || $("copy-receipt").hidden;
  $("stop").hidden = !["starting","running","stopping"].includes(status.state);
  $("stop").disabled = !token || submitting || !["starting","running"].includes(status.state);
  $("state-title").textContent = working ? "执行进度" : "最近执行";
  $("return-overview").textContent = working ? "查看执行进度" : "返回总览";
  $("return-overview").disabled = $("new-local-order").disabled = submitting;
  $("message").textContent = status.state === "idle" && token && !status.preset ? "暂无执行记录。" :
    receiptMessage(status) || stateNames[status.state] || "等待读取执行状态。";
  const live = JSON.stringify(status);
  if (live !== liveSignature) {
    $("live").replaceChildren(...(status.preset ? [receipt(status,status.preset,true)] : []));
    liveSignature = live;
  }
  if (!incoming) { $("run").disabled = true; return; }
  const daily = incoming.frequency === "daily";
  const legacyIssue = legacyOrderIssue();
  $("legacy-order-hint").hidden = !legacyIssue;
  $("legacy-order-hint").textContent = legacyIssue;
  $("manual-start-hint").hidden = !local || !token || daily || saved || incoming.run.mode === "exploration";
  $("manual-start-hint").textContent = canWakeManual
    ? "确认后，执行器会自动打开已配置的 MuMu 实例，等连接就绪再开始委托。"
    : "当前执行器需要先打开 MuMu。更新执行器后可随委托自动启动。";
  const login = local && ["daily","limbo","silence","chapterOne","lucidscape"].includes(incoming.run.mode);
  const hasSaved = login && !daily && canRunSaved && savedLogins.length > 0;
  $("stored-login").disabled = $("stored-login").hidden = !hasSaved;
  if (!selectedLoginTouched && hasSaved) {
    $("login-method").value = "stored";
    if (savedLogins.length === 1) $("login-source").value = savedLogins[0].source + ":" + savedLogins[0].id;
    selectedLoginTouched = true;
  }
  const stored = login && $("login-method").value === "stored";
  $("login-source-row").hidden = !stored;
  $("login-source").disabled = !stored || submitting;
  const password = login && $("login-method").value === "password";
  const closeUnavailable = Boolean(local && incoming.run.closeEmulator && !canCloseEmulator);
  const retest = Boolean(incoming.run.limbo?.testFloor);
  $("retest-confirm-row").hidden = !retest;
  $("retest-confirm").disabled = !retest || submitting || saved;
  $("retest-unavailable").hidden = !retest || canRetestLimbo;
  $("close-unavailable").hidden = !closeUnavailable;
  $("login-options").hidden = !login;
  $("login-method").disabled = !login || submitting || saved;
  $("credentials").hidden = !password;
  $("sdk-agreement").hidden = !password;
  $("sdk-consent").disabled = !consentCapable || !password || submitting || saved;
  $("sdk-unavailable").hidden = !password || consentCapable;
  if (!consentCapable) $("sdk-consent").checked = false;
  $("edit-local-order").hidden = !localDraftOrder || saved;
  $("edit-local-order").disabled = submitting;
  for (const field of [$("account"),$("password")]) {
    field.disabled = !password || submitting || saved;
    field.required = password;
  }
  $("login-hint").textContent = !local ? "请从本机执行器确认此委托。" :
    stored ? "执行器会使用所选账号的本机登录资料和协议授权。" :
    $("login-method").value === "retain" ? "这次修改沿用该计划在本机保存的登录设置。" :
    editingPlan?.loginMethod === "password" && !password ? "保存后将移除此计划的加密账号和协议授权，改用 MuMu 当前会话。" :
    editingPlan?.loginMethod === "password" && password ? "保存后将用本次输入替换该计划的账号、密码和协议授权，并在本机加密保存。" :
    password && daily ? "启用后，凭据使用当前 Windows 用户的 DPAPI 加密保存在这台电脑。" :
    password ? "本次登录凭据只发送给本机执行器。" :
    login ? "适用于 MuMu 已登录的账号。若游戏停在登录页，请选择已保存的账号或输入账号密码。" : "请先在 MuMu 登录官服。";
  $("run").textContent = saved ? (daily ? "已保存每日计划" : "已提交") :
    editingPlan ? "保存计划修改" : daily ? "确认并启用每日计划" : "确认并立即执行";
  $("run").disabled = !token || !local || submitting || saved || closeUnavailable || Boolean(legacyIssue) || (retest && (!canRetestLimbo || !$("retest-confirm").checked)) ||
    (stored && (!hasSaved || !$("login-source").value)) || (editingPlan && !canEditSchedules) || (!daily && working);
}

function legacyOrderIssue() {
  if ((incoming?.run.mode === "silence" || incoming?.run.silence) && local && token && !canSilence) return "请更新本机执行器后再提交无声综合征委托。";
  if (incoming?.run.mode === "lucidscape" && local && token && !canLucid) return "请更新本机执行器后再提交醒梦域委托。";
  if (incoming?.run.mode === "exploration" && local && token && !canExplore) return "请更新本机执行器后再提交活动探索委托。";
  if (incoming?.run.mode === "chapterOne" && local && token && !canPlayChapterOne) return "请更新本机执行器后再提交第一章委托。";
  if (incoming?.run.storyProgress && local && token && !canProgressStory) return "此执行器版本无法推进当期主线。请更新本机执行器或返回修改委托。";
  if (incoming?.run.candy) return "旧委托包含糖果补充。请选择「返回修改」，以仅消耗现有活性的设置重新预览。";
  if (!editingPlan && incoming?.frequency === "daily" && linkedScheduleId) {
    if (!knownScheduleIds) return "正在核对此委托是否已有每日计划。请保持执行器在线。";
    if (knownScheduleIds.has(linkedScheduleId)) return "此委托已保存为每日计划。请返回总览，选择原计划旁的「编辑计划」。";
  }
  return "";
}

function actionButton(text, click) {
  const button = elem("button",text,"text-button");
  button.type = "button";
  button.addEventListener("click",click);
  return button;
}
function renderSchedules(next) {
  knownScheduleIds = new Set(next.map(row=>row.id));
  const signature = JSON.stringify([canEditSchedules,canRunSaved,busyStates.has(status.state),next]);
  if (signature === scheduleSignature) return;
  scheduleSignature = signature;
  if (!next.length) {
    $("schedules").replaceChildren(elem("p","暂无每日计划。","muted schedule-empty"));
    return;
  }
  const entries = next.map(row => {
    const section = elem("article",undefined,"schedule-row"), head = elem("div",undefined,"plan-heading");
    const title = elem("div",undefined,"plan-title");
    title.append(elem("h3",row.label),elem("span",row.enabled ? "已启用" : "已暂停",row.enabled ? "enabled" : "paused"));
    head.append(title);
    const planTools = elem("div",undefined,"plan-tools");
    if (canRunSaved) {
      const once = actionButton("执行一次",async ()=>{
        if (!busyStates.has(status.state) && await action("schedules/once",{id:row.id})) $("state-title").focus();
      });
      once.disabled = busyStates.has(status.state);
      planTools.append(once);
    }
    if (canEditSchedules) planTools.append(actionButton("编辑计划",()=>editPlan(row)));
    head.append(planTools);
    const when = "每日 " + row.time + " · " + (row.loginMethod === "password" ? "账号密码登录" : "当前会话");
    const nextTime = row.nextRunAt && Date.parse(row.nextRunAt) < Date.now() - 60_000 ? "待执行 · 原定 " : "下次执行 ";
    section.append(head,elem("p",when + (row.nextRunAt ? "　" + nextTime + stamp(row.nextRunAt) : ""),"muted"));
    const info = elem("details",undefined,"plan-details");
    info.append(elem("summary","计划详情与管理"));
    if (row.preset?.targets?.length) info.append(elem("p",row.preset.targets.map(targetName).join(" → "),"muted"));
    else if (row.preset?.target) info.append(elem("p",targetName(row.preset.target),"muted"));
    if (row.preset?.limbo?.enabled) info.append(elem("p",limboSummary(row.preset.limbo),"muted"));
    if (row.preset?.silence) info.append(elem("p","追加无声综合征一局","muted"));
    if (row.preset?.storyProgress) info.append(elem("p","日常刷取前先执行当期主线","muted"));
    if (row.preset?.closeEmulator) info.append(elem("p","委托完成后关闭 MuMu","muted"));
    if (row.lastRun) {
      const history = elem("details"), last = row.lastRun;
      const summary = last.retryAt && row.enabled && row.nextRunAt === last.retryAt ? "等待游戏或设备空闲" : stateNames[last.state] || last.state;
      history.append(elem("summary","上次执行 · " + stamp(last.startedAt) + " · " + summary),
        elem("p",receiptMessage(last) || ""),receipt(last,row.preset));
      for (const earlier of last.previousAttempts || []) {
        const prior = elem("details",undefined,"receipt-steps");
        prior.append(elem("summary","此前尝试 · " + stamp(earlier.startedAt) + " · " + (stateNames[earlier.state] || earlier.state)),
          elem("p",receiptMessage(earlier) || ""),receipt(earlier,row.preset));
        history.append(prior);
      }
      info.append(history);
    }
    const recovery = elem("div",undefined,"plan-tools");
    if (row.canResume === true && Array.isArray(row.resumePhases) && row.resumePhases.length &&
        row.resumePhases.every(key => Object.hasOwn(phaseNames,key) && key !== "material")) {
      const scope = row.resumePhases.map(key => phaseNames[key]).join("、");
      const totals = [], last = row.lastRun || {};
      if (Number.isInteger(last.freeCompleted)) totals.push("免费意志解析已结算 " + last.freeCompleted + " 次");
      if (Number.isInteger(last.completed)) totals.push("材料已结算 " + last.completed + " 次");
      const confirmed = totals.length ? "原单累计 · " + totals.join("，") : "原单结算次数待核对";
      section.append(elem("p",confirmed),elem("p","本次续办 · " + scope + "。保留原单回执，跳过材料刷取。","muted"));
      recovery.append(actionButton("续办未核实项目",()=>{
        if (window.confirm("预约续办“" + row.label + "”？\n" + confirmed + "\n续办范围：" + scope + "。材料关卡将跳过。")) {
          return action("schedules/resume",{id:row.id});
        }
      }));
    } else if (row.canRetry === true && !row.canResume) {
      section.append(elem("p","已确认上次执行在日常开始前中止，可以安全重试。","muted"));
      recovery.append(actionButton("安全重试此计划",()=>{
        if (window.confirm("预约重试“" + row.label + "”？执行器会再次核实本次日常尚未开始。")) {
          return action("schedules/retry",{id:row.id});
        }
      }));
    }
    if (recovery.children.length) section.append(recovery);
    const actions = elem("div",undefined,"plan-tools");
    actions.append(actionButton(row.enabled ? "暂停" : "恢复",()=> action("schedules/toggle",{id:row.id,enabled:!row.enabled})));
    if (!canEditSchedules) {
      const edit = elem("form",undefined,"time-editor");
      edit.hidden = true;
      const label = elem("label","新的每日时间"), time = elem("input");
      time.type = "time"; time.value = row.time; time.required = true; label.append(time);
      const apply = elem("button","保存时间","text-button"); apply.type = "submit";
      edit.append(label,apply);
      edit.addEventListener("submit", async event => {
        event.preventDefault();
        if (CommissionPreset.validTime(time.value) && await action("schedules/time",{id:row.id,time:time.value})) edit.hidden = true;
      });
      actions.append(actionButton("调整时间",()=> { edit.hidden = !edit.hidden; if (!edit.hidden) time.focus(); }));
      info.append(edit);
    }
    actions.append(actionButton("删除",()=> { if (window.confirm("删除每日计划“" + row.label + "”？")) action("schedules/delete",{id:row.id}); }));
    info.append(actions); section.append(info);
    return section;
  });
  $("schedules").replaceChildren(...entries);
}

async function read(path) {
  const response = await fetch("/api/" + path,{cache:"no-store",signal:AbortSignal.timeout(5000)});
  if (!response.ok) throw new Error("读取本机数据失败。");
  return response.json();
}
let startupScriptRequested = false;
async function sync() {
  if (submitting || syncing || !local) return;
  const version = serial;
  syncing = true;
  try {
    const [device,plans] = await Promise.allSettled([read("status"),read("schedules")]);
    if (submitting || version !== serial) return;
    if (device.status === "fulfilled") {
      const {token:secret,capabilities,...next} = device.value;
      if (capabilities?.windowsStartup && !startupScriptRequested) {
        startupScriptRequested = true;
        const script = document.createElement("script");
        script.src = "./mumu-autostart-ui.js";
        script.onerror = () => { startupScriptRequested = false; script.remove(); };
        document.head.append(script);
      }
      consentCapable = capabilities?.sdkConsent === true;
      canEditSchedules = capabilities?.editSchedules === true;
      canCloseEmulator = capabilities?.closeEmulator === true;
      canRetestLimbo = capabilities?.limboRetest === true;
      canProgressStory = capabilities?.storyProgress === true;
      canPlayChapterOne = capabilities?.chapterOne === true;
      canExplore = capabilities?.exploration === true;
      canSilence = capabilities?.silence === true;
      canLucid = capabilities?.lucidscape === true;
      canWakeManual = capabilities?.manualWake === true;
      canRunSaved = capabilities?.singleOrder === true;
      status = next; token = secret;
      if (typeof TimekeeperQueue !== "undefined") TimekeeperQueue.sync(capabilities?.accountQueue === true, secret, next,
        plans.status === "fulfilled" && Array.isArray(plans.value.schedules) ? plans.value.schedules : []);
      if (typeof TimekeeperIntake !== "undefined") TimekeeperIntake.sync(capabilities?.intake === true,secret);
    } else {
      token = null; consentCapable = canEditSchedules = canCloseEmulator = canRetestLimbo = canProgressStory = canPlayChapterOne = canExplore = canLucid = canSilence = canWakeManual = canRunSaved = false;
      status = {...status, message:"本机执行器未连接，请检查终端。"};
      if (typeof TimekeeperQueue !== "undefined") TimekeeperQueue.disconnect();
    }
    setDraftFields();
    const choices = plans.status === "fulfilled" && Array.isArray(plans.value.savedLogins) ? plans.value.savedLogins : [];
    if (JSON.stringify(choices) !== JSON.stringify(savedLogins)) {
      const old = $("login-source").value;
      savedLogins = choices;
      const value = p=>p.source + ":" + p.id;
      $("login-source").replaceChildren(new Option("请选择本次执行的账号",""),...choices.map(p=>
        new Option((p.source === "profile" ? "账号档案 · " : "每日计划 · ")+p.label,value(p))));
      $("login-source").value = choices.some(p=>value(p)===old) ? old : "";
    }
    if (plans.status === "fulfilled" && Array.isArray(plans.value.schedules)) renderSchedules(plans.value.schedules);
    else {
      knownScheduleIds = null;
      if (!scheduleSignature) $("schedules").textContent = "未能读取每日计划。请确认本机执行器为最新版。";
    }
    render();
  } finally { syncing = false; }
}
async function action(route,body = {}) {
  if (!local || !token || submitting) return false;
  serial++;
  submitting = true;
  render();
  try {
    const response = await fetch("/api/" + route,{
      method:"POST", headers:{"Content-Type":"application/json","X-Timekeeper-Token":token},
      body:JSON.stringify(body),signal:AbortSignal.timeout(20000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "操作未完成。");
    if (route === "schedules/once") {
      status = result;
      notice("");
    } else if (route.startsWith("schedules/")) {
      if (Array.isArray(result.schedules)) renderSchedules(result.schedules);
      if (route === "schedules/retry" || route === "schedules/resume") {
        const label = route.endsWith("/resume") ? "续办未核实项目" : "安全重试";
        const when = result.retryAt || result.schedules?.find(row=>row.id === body.id)?.lastRun?.retryAt;
        notice("已预约" + label + (when ? "，北京时间 " + stamp(when) : "") + "。");
      } else notice(route.endsWith("/save") ? "每日计划已保存在本机。可在下方查看下次执行时间。" : "每日计划已更新。");
    } else {
      status = result;
      notice(route === "limbo/resume" ? "已提交原深眠委托的续办请求，进度见执行回执。" : "");
    }
    return true;
  } catch (error) {
    notice(error.name === "TypeError" || error.name === "TimeoutError" ? "本机暂未响应。请先核对计划或回执，再决定是否重试。" : error.message);
    return false;
  } finally { submitting = false; render(); }
}

$("preset").addEventListener("submit",async event => {
  event.preventDefault();
  if (!incoming || !local || !token || saved || submitting) return;
  if (legacyOrderIssue()) { notice(legacyOrderIssue()); return; }
  if (incoming.run.closeEmulator && !canCloseEmulator) { notice($("close-unavailable").textContent); return; }
  const daily = incoming.frequency === "daily";
  if (incoming.run.limbo?.testFloor && (daily || !canRetestLimbo || !$("retest-confirm").checked)) {
    notice(canRetestLimbo ? "请核对本次复测的星球和重置范围。" : $("retest-unavailable").textContent); return;
  }
  if (editingPlan && (!canEditSchedules || !daily || editingPlan.id !== incoming.id)) return;
  if (!daily && busyStates.has(status.state)) return;
  const preset = CommissionPreset.forWorker(incoming.run);
  const usePassword = ["daily","limbo","silence","chapterOne","lucidscape"].includes(incoming.run.mode) && $("login-method").value === "password";
  const account = usePassword ? $("account").value.trim() : "";
  const password = usePassword ? $("password").value : "";
  const sdkConsent = Boolean(usePassword && consentCapable && $("sdk-consent").checked);
  const useStored = !daily && ["daily","limbo","silence","chapterOne","lucidscape"].includes(incoming.run.mode) && $("login-method").value === "stored";
  const source = useStored ? savedLogins.find(p=>p.source + ":" + p.id === $("login-source").value) : null;
  if (useStored && (!canRunSaved || !source)) { notice("请选择本次要登录的账号。"); return; }
  if (usePassword && (!account || !password)) { notice("请填写官服账号和密码。"); return; }
  if (daily && !CommissionPreset.validTime(incoming.time)) { notice("请返回修改每日执行时间。"); return; }
  clearCredentials();
  const login = editingPlan && $("login-method").value === "retain" ? {retainCredentials:true} : {account,password,sdkConsent};
  const accepted = daily
    ? await action("schedules/save",{ id:incoming.id,label:incoming.label,time:incoming.time,preset,
        ...(editingPlan ? {editExisting:true} : {createOnly:true}), ...login })
    : await action("run",preset.mode === "exploration" ? preset : source ? {...preset,savedLogin:{source:source.source,id:source.id}} : {...preset,account,password,sdkConsent});
  if (accepted) {
    saved = true; showOverview();
    $(daily ? "schedules-title" : "state-title").focus();
  }
});
$("local-draft").addEventListener("submit", event => {
  event.preventDefault();
  if (!local || workspaceView !== "draft" || submitting) return;
  const budget = $("local-budget").value;
  const frequency = editingPlan ? "daily" : $("local-frequency").value;
  const time = frequency === "daily" ? $("local-time").value : "12:00";
  const limboOnly = $("local-mode").value === "limbo";
  const standalone = $("local-mode").value === "stage";
  const chapter = $("local-mode").value === "chapterOne";
  const lucid = $("local-mode").value === "lucidscape";
  const exploration = $("local-mode").value === "exploration";
  const draft = $("local-mode").value === "silence" ? {mode:"silence",candy:false} : lucid ? {mode:"lucidscape",candy:false} : standalone ? stageDraft() : exploration ? {mode:"exploration",candy:false} : chapter ? {mode:"chapterOne",candy:false} : limboOnly ? {mode:"limbo"} :
    { mode:"daily", targetIds:localTargets, budget, count:budget === "all" ? 999 : Number($("local-count").value), candy:false };
  if (draft.mode === "daily" && $("local-silence").checked) draft.silence = true;
  if (draft.mode === "daily" && $("local-extra").checked) draft.extra = stageDraft();
  if (draft.mode === "daily" && $("local-story").checked) draft.storyProgress = true;
  if (!standalone && !exploration && !lucid && $("local-close").checked) draft.closeEmulator = true;
  if (limboOnly || (draft.mode === "daily" && $("local-limbo").checked)) draft.limbo = {enabled:true, manualFrom:Number($("local-from").value)};
  if (limboOnly && frequency === "once" && $("local-retest").value) draft.limbo.testFloor = Number($("local-retest").value);
  const run = CommissionPreset.normalize(draft);
  if (!run || !CommissionPreset.validTime(time)) { notice("请检查材料、次数和执行时间。"); return; }
  notice("");
  const defaultLabel = (run.mode === "silence" || standalone || chapter || exploration || lucid) ? CommissionPreset.describe(run) : limboOnly ? (draft.limbo.testFloor ? "深眠域复测 · EX-" + draft.limbo.testFloor : "深眠域挑战") :
    "日常委托 · " + localTargets.map(id => TimekeeperPicker.get(id).material).join("、");
  const label = editingPlan && !editingPlan.label.startsWith("日常委托 · ") ? editingPlan.label : defaultLabel;
  const id = editingPlan?.id || (frequency === "daily" && linkedScheduleId) || crypto.randomUUID();
  presentOrder({id,label,frequency,time,run},true);
  $("incoming-title").focus();
});
$("add-local-material").addEventListener("click", () => {
  if (localTargets.length >= 3) return;
  const used = new Set(localTargets.map(id => TimekeeperPicker.get(id).material));
  const available = row => row && row.kind !== "analysis" && !used.has(row.material);
  const bottle = CommissionPreset.catalog.find(row => row.material === "金钟灵质瓶" && row.stage === "14-20E");
  const next = available(bottle) ? bottle : CommissionPreset.catalog.find(available);
  if (next) { localTargets.push(next.id); drawLocalMaterials(); }
});
for (const id of ["local-mode","local-budget","local-frequency","local-limbo","local-from","local-retest","local-close","local-extra","local-stage-kind","local-stage-choice"]) $(id).addEventListener("change", setDraftFields);
$("retest-confirm").addEventListener("change", render);
$("review-exploration").addEventListener("click", () => {
  if ($("review-exploration").disabled || !Number.isInteger(status.reviewExplorationStage)) return;
  if (window.confirm("请确认 MuMu 仍是原账号的同一场探索结算。工作台将核对胜利、地图星标和活动奖励。")) {
    return action("run",{mode:"exploration",candy:false,reviewStage:status.reviewExplorationStage});
  }
});
$("resume-limbo").addEventListener("click", () => {
  if ($("resume-limbo").disabled || !status.canResumeLimbo) return;
  if (window.confirm("请确认原账号仍在 MuMu 的深眠界面。继续后将重新核对本单进度，并保留已确认的胜利回执。如果已切换账号，请取消。")) {
    return action("limbo/resume",{id:status.limboResumeId});
  }
});
$("copy-receipt").addEventListener("click", () => {
  if ($("copy-receipt").disabled) return;
  const preset = status.preset;
  const run = planRun({...preset,candy:false,limbo:preset.limbo ? {enabled:true,manualFrom:preset.limbo.manualFrom} : undefined});
  if (!run) { notice("关卡目录已变更，请重新选择目标。"); return; }
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  resetDraft();
  loadDraftRun(run, "once", "12:00");
  presentOrder({id:crypto.randomUUID(),label:"从上次配置新建委托",frequency:"once",time:"12:00",run},true);
  notice(run.mode === "limbo" ? "已复制深眠配置。本单沿用本期进度。" : "已复制委托配置，请核对后确认。");
  $("incoming-title").focus();
});
$("new-local-order").addEventListener("click", () => {
  if (submitting) return;
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  notice(""); resetDraft(); presentOrder(null); $("builder-title").focus();
});
$("return-overview").addEventListener("click", () => {
  if (submitting) return;
  notice(""); showOverview(); $("state-title").focus();
});
$("edit-local-order").addEventListener("click", () => {
  if (!localDraftOrder || submitting || saved) return;
  notice(""); presentOrder(null); $("builder-title").focus();
});
$("login-method").addEventListener("change",()=> {selectedLoginTouched = true; clearCredentials();render();});
$("login-source").addEventListener("change",()=> {selectedLoginTouched = true;render();});
$("check").addEventListener("click",()=>action("check"));
$("stop").addEventListener("click",()=>{ if (!$("stop").disabled) return action("stop"); });
window.addEventListener("pagehide",clearCredentials);
window.addEventListener("hashchange",()=> {notice("");showOrder();});
if (!local && location.protocol === "https:") {
  forwardHostedBookmark();
} else {
  if (local) resetDraft();
  else status.message = "请在运行 MuMu 的电脑上打开本机工作台。";
  showOrder();
  sync();
  if (local) setInterval(sync,2500);
}
