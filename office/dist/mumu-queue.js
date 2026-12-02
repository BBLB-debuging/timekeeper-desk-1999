"use strict";

const TimekeeperQueue = (() => {
  let initialized = false, secret, state, editing, polling = false, sending = false;
  let selected = [], materials = [], dirty = false, version = 0, deviceBusy = false;
  let profileKey = "", resultKey = "";
  let importPlans = [], importKey = "";
  const panel = () => $("queue-panel");
  const message = text => { $("queue-message").textContent = text; };
  const currentRun = () => state?.run?.state === "running";
  const profile = id => state?.profiles.find(item => item.id === id);
  const pendingEdit = () => editing !== undefined;

  function secretFields() {
    const replace = pendingEdit() && (!editing || $("queue-replace").checked);
    $("queue-login").hidden = !replace;
    for (const id of ["queue-account","queue-password"]) {
      $(id).disabled = !replace || sending;
      $(id).required = replace;
    }
    $("queue-consent").disabled = !replace || sending;
  }
  function clearSecret() {
    $("queue-account").value = $("queue-password").value = "";
    $("queue-consent").checked = false;
  }
  function closeEditor() {
    editing = undefined;
    clearSecret();
    $("queue-editor").hidden = true;
    updateControls();
  }
  function updateControls() {
    const locked = !state || !secret || sending || currentRun();
    $("queue-controls").hidden = pendingEdit();
    $("queue-results").hidden = pendingEdit();
    $("queue-controls").disabled = locked || pendingEdit();
    $("queue-profile-save").disabled = locked;
    const timedServices = state?.profiles.some(p=>p.serviceTerm && p.serviceStatus!=="expired");
    $("queue-time-row").hidden = !$("queue-daily").checked && !timedServices;
    $("queue-time").disabled = $("queue-time-row").hidden;
    $("queue-now").disabled = !selected.length || locked || deviceBusy;
    $("queue-all").disabled = !state?.profiles.length || locked || deviceBusy;
    $("queue-add").disabled = (state?.profiles.length || 0) >= 64;
    drawImportOptions();
    $("queue-save").disabled = locked || (!selected.length && $("queue-daily").checked);
    $("queue-count-row").hidden = $("queue-budget").value !== "count";
    $("queue-count").disabled = $("queue-count-row").hidden;
    $("queue-floor").disabled = $("queue-floor-row").hidden = !$("queue-limbo").checked;
    $("queue-add-material").hidden = materials.length >= 3;
    secretFields();
  }
  function drawImportOptions() {
    const imported = new Set(state?.profiles.map(p=>p.sourcePlanId));
    const available = importPlans.filter(p=>!imported.has(p.id));
    $("queue-import-row").hidden = !available.length || !state || $("queue-add").disabled;
    const key=JSON.stringify(available);
    if (importKey === key) return;
    importKey=key;
    const select=$("queue-import-plan"), old=select.value;
    select.replaceChildren(...available.map(p=>new Option(p.label,p.id)));
    select.value = available.find(p=>p.id===old)?.id || available[0]?.id || "";
  }
  function markChanged() {
    dirty = true;
    $("queue-plan-status").textContent = "设置已修改，保存后应用于每日队列。";
    updateControls();
  }
  function drawProfiles() {
    const key = JSON.stringify([state.profiles, selected,deviceBusy]);
    if (key === profileKey) return;
    profileKey = key;
    const box = $("queue-profiles");
    box.replaceChildren();
    if (!state.profiles.length) {
      box.append(elem("p","尚无账号档案。","muted"));
      return;
    }
    const ordered = [...selected.map(profile).filter(Boolean), ...state.profiles.filter(p=>!selected.includes(p.id))];
    for (const p of ordered) {
      const index = selected.indexOf(p.id);
      const item = elem("article",undefined,"queue-row");
      const label = elem("label",undefined,"check-line"), check = elem("input");
      check.type = "checkbox"; check.checked = index >= 0;
      label.append(check,elem("strong",(index >= 0 ? (index+1)+". " : "") + p.label));
      check.addEventListener("change",()=>{
        selected = selected.filter(id=>id !== p.id);
        if (check.checked) selected.push(p.id);
        markChanged(); drawProfiles();
      });
      const targets = p.preset.targets || (p.preset.target ? [p.preset.target] : []);
      const budget = p.preset.budget === "all" ? "刷完现有活性" : "最多 " + p.preset.count + " 次";
      const tools = elem("div",undefined,"plan-tools");
      if (index >= 0) {
        function move(offset) {
          const next = index + offset;
          [selected[index],selected[next]] = [selected[next],selected[index]];
          markChanged(); drawProfiles();
        }
        const up = actionButton("上移",()=>move(-1)), down = actionButton("下移",()=>move(1));
        up.disabled = index === 0; down.disabled = index === selected.length-1;
        tools.append(up,down);
      }
      const once = actionButton("执行此号一次",()=>startOnce([p.id]));
      once.disabled = deviceBusy;
      tools.append(once,actionButton("编辑",()=>openEditor(p)),
        actionButton("删除",()=>{
          if (window.confirm("删除账号档案“" + p.label + "”及其本机登录资料？")) {
            return change("profiles/delete",{id:p.id},"账号档案已删除。");
          }
        }));
      item.append(label,elem("p",targets.map(targetName).join(" → ") + " · " + budget,"muted"),tools);
      if (p.preset.silence) item.append(elem("p","追加无声综合征一局","muted"));
      if (p.preset.storyProgress) item.append(elem("p","日常刷取前先执行当期主线","muted"));
      if (p.serviceTerm) {
        const status={upcoming:"未开始",active:"服务中",expired:"已到期"}[p.serviceStatus] || "限期服务";
        item.append(elem("p",status+" · "+p.serviceTerm.fromDay+" 至 "+p.serviceTerm.untilDay+"（北京时间，含首尾两日）","muted"));
      }
      box.append(item);
    }
  }
  function drawResults() {
    const run = state.run;
    const key = JSON.stringify([run,state.history]);
    if (key === resultKey) return;
    resultKey = key;
    const box = $("queue-results");
    box.replaceChildren();
    if (!run) return;
    box.append(elem("h3","队列回执"));
    appendRun(box,run);
    if (state.history?.length) {
      const history=elem("details",undefined,"queue-result");
      history.append(elem("summary","之前的执行记录（最近 "+state.history.length+" 轮）"));
      for (const previous of state.history) {
        const entry=elem("details",undefined,"queue-result");
        entry.append(elem("summary",stamp(previous.startedAt)+" · "+previous.items.length+" 个账号 · "+(stateNames[previous.state] || previous.state)));
        appendRun(entry,previous);
        history.append(entry);
      }
      box.append(history);
    }
  }
  function appendRun(box,run) {
    const title = (run.source === "scheduled" ? "定时" : "立即") + "执行 · " + (stateNames[run.state] || run.state);
    box.append(elem("p",title + " · " + stamp(run.startedAt) + "（北京时间）"));
    for (const item of run.items) {
      const line = elem("details",undefined,"queue-result");
      line.append(elem("summary",item.label+" · "+(item.state === "pending" ? "未开始" : stateNames[item.state] || item.state)));
      if (item.state==="skipped") {
        line.append(elem("p",item.receipt?.message || "本次已跳过。"));
      } else if (item.receipt) {
        line.append(elem("p",receiptMessage(item.receipt) || ""),receipt(item.receipt,item.receipt.preset || item.preset || profile(item.id)?.preset));
      }
      if (item.conflictMessage) line.append(elem("p",item.conflictMessage));
      for (const earlier of item.conflictAttempts || []) {
        const attempt = elem("details");
        attempt.append(elem("summary","此前异地登录 · " + stamp(earlier.sessionConflict.occurredAt)),
          receipt(earlier,earlier.preset || item.preset));
        line.append(attempt);
      }
      if (run === state.run && run.state === "incomplete" && item.retryConflictId) {
        line.append(actionButton("号主已交还，重试此账号",()=>{
          if (window.confirm("请确认号主已退出游戏并同意交还账号。本次只重试该账号，其他账号的结算会保留。")) {
            return change("queue/retry-conflict",{runId:run.id,id:item.id,conflictId:item.retryConflictId,ownerReleased:true},
              "已开始重试当前账号。");
          }
        }));
      }
      box.append(line);
    }
  }
  function render(data, resetPlan = false) {
    if (!data || !Array.isArray(data.profiles) || !Array.isArray(data.plan?.ids)) throw new Error("队列回执格式无效。");
    state = data;
    if (!dirty || resetPlan) {
      selected = [...data.plan.ids];
      $("queue-daily").checked = data.plan.enabled;
      $("queue-time").value = data.plan.time || "12:00";
      dirty = false;
      const regular = data.plan.enabled ? "所选账号每日执行 · 下次 " + stamp(data.plan.nextRunAt) + "（北京时间）。" : "所选账号每日队列已关闭。";
      $("queue-plan-status").textContent = regular + (data.plan.serviceNextAt ?
        " 已批准的限期委托自动执行，下次 " + stamp(data.plan.serviceNextAt) + "（北京时间）。" : "");
    }
    selected = selected.filter(id=>Boolean(profile(id)));
    drawProfiles(); drawResults(); updateControls();
  }
  async function load() {
    if (!secret || !panel().open || polling || sending) return;
    const snapshot = version;
    polling = true;
    try {
      const data = await read("queue");
      if (snapshot === version) render(data);
    } catch (err) {
      if (snapshot === version) { state = null; updateControls(); message("未能读取多账号队列，请检查本机执行器。"); }
    } finally { polling = false; }
  }
  async function change(route, body, success) {
    if (!secret || !state || sending || currentRun()) return false;
    sending = true; version++; updateControls();
    try {
      const response = await fetch("/api/"+route,{method:"POST",cache:"no-store",
        headers:{"Content-Type":"application/json","X-Timekeeper-Token":secret},
        body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "队列操作失败。");
      render(data, route === "queue/save");
      message(success);
      return true;
    } catch (err) {
      message(err.name === "TimeoutError" || err.name === "TypeError" ? "未收到响应，请先核对队列回执，再决定是否重试。" : err.message);
      return false;
    } finally { sending = false; updateControls(); }
  }
  function startOnce(ids) {
    if (ids.length && !deviceBusy && !pendingEdit()) return change("queue/run",{ids},"已开始本次执行，可在队列回执查看每个账号的结算。");
  }
  function drawMaterials(keep) {
    const holder = $("queue-materials");
    const rows = materials.map((id,index)=>{
      if (keep === index) return holder.children[index];
      const row = elem("fieldset",undefined,"local-material-row");
      row.append(elem("legend","材料 " + (index+1)));
      const pair = elem("div",undefined,"inline-fields");
      for (const [text,key] of [["仓库材料或资源","material"],["获取关卡","materialStage"]]) {
        const label = elem("label",text), select = elem("select");
        select.dataset[key] = ""; label.append(select); pair.append(label);
      }
      const others = new Set(materials.filter((_,i)=>i!==index).map(t=>TimekeeperPicker.get(t).material));
      TimekeeperPicker.mount(pair,id,chosen=>{
        const switched = TimekeeperPicker.get(materials[index]).material !== chosen.material;
        materials[index] = chosen.id;
        if (switched) drawMaterials(index);
      }, target => target.kind !== "analysis" && !others.has(target.material));
      row.append(pair);
      if (materials.length > 1) row.append(actionButton("移除材料 "+(index+1),()=>{
        materials.splice(index,1); drawMaterials();
      }));
      return row;
    });
    if (keep === undefined) holder.replaceChildren(...rows);
    else rows.forEach((row,index)=>{ if (index !== keep) holder.replaceChild(row,holder.children[index]); });
    updateControls();
  }
  function openEditor(p) {
    const run = p && planRun(p.preset);
    if (p && (!run?.targetIds?.length || run.targetIds.some(id=>TimekeeperPicker.get(id)?.kind === "analysis"))) {
      message("此档案包含当前目录无法编辑的材料，请先核对原委托。"); return;
    }
    editing = p || null;
    clearSecret();
    $("queue-editor").hidden = false;
    $("queue-editor-title").textContent = p ? "编辑账号档案" : "新建账号档案";
    $("queue-name").value = p?.label || "";
    $("queue-replace-row").hidden = !p; $("queue-replace").checked = false;
    $("queue-budget").value = run?.budget || "all";
    $("queue-count").value = String(run?.budget === "count" ? run.count : 1);
    $("queue-limbo").checked = Boolean(run?.limbo);
    $("queue-silence").checked = run?.silence === true;
    $("queue-story").checked = run?.storyProgress === true;
    $("queue-floor").value = String(run?.limbo?.manualFrom ?? 5);
    materials = run ? [...run.targetIds] : [TimekeeperPicker.initial.id];
    drawMaterials(); message(""); $("queue-name").focus();
  }
  async function saveProfile(event) {
    event.preventDefault();
    if (!pendingEdit() || sending || !secret || !state || currentRun()) return;
    if ($("queue-story").checked && !canProgressStory) { message("请更新本机执行器后再保存当期主线任务。"); return; }
    const budget = $("queue-budget").value;
    const raw = {mode:"daily",targetIds:materials,budget,count:budget === "all" ? 999 : Number($("queue-count").value),
      candy:false,closeEmulator:true};
    if (editing?.preset.extra) raw.extra = planRun(editing.preset.extra);
    if ($("queue-silence").checked) raw.silence = true;
    if ($("queue-story").checked) raw.storyProgress = true;
    if ($("queue-limbo").checked) raw.limbo = {enabled:true,manualFrom:Number($("queue-floor").value)};
    const run = CommissionPreset.normalize(raw), label = $("queue-name").value.trim();
    if (!run || !label) { message("请填写档案名称并核对材料和次数。"); return; }
    const login = editing && !$("queue-replace").checked ? {retainCredentials:true} :
      {account:$("queue-account").value.trim(),password:$("queue-password").value,sdkConsent:$("queue-consent").checked};
    if (!login.retainCredentials && (!login.account || !login.password)) { message("请填写官服账号和密码。"); return; }
    const ok = await change("profiles/save",{...(editing ? {id:editing.id} : {}), label,preset:CommissionPreset.forWorker(run),...login},
      "档案已保存。勾选账号后可安排队列。");
    if (ok) closeEditor();
  }
  function init() {
    initialized = true;
    $("queue-floor").replaceChildren(...Array.from({length:8},(_,i)=>new Option(i === 7 ? "允许挑战全部七个星球" : "从第 "+(i+1)+" 个星球起手动",String(i+1))));
    panel().addEventListener("toggle",()=>{ if (panel().open) load(); else closeEditor(); });
    $("queue-add").addEventListener("click",()=>openEditor(null));
    $("queue-import").addEventListener("click",()=>{
      const id=$("queue-import-plan").value;
      if (id && !$("queue-import-row").hidden) return change("profiles/from-plan",{id},"已有登录和材料已存为账号档案，可以加入本次队列。");
    });
    $("queue-cancel").addEventListener("click",closeEditor);
    $("queue-replace").addEventListener("change",()=>{ clearSecret(); updateControls(); });
    $("queue-editor").addEventListener("submit",saveProfile);
    $("queue-budget").addEventListener("change",updateControls);
    $("queue-limbo").addEventListener("change",updateControls);
    $("queue-add-material").addEventListener("click",()=>{
      if (materials.length >= 3) return;
      const used = new Set(materials.map(id=>TimekeeperPicker.get(id).material));
      const available = r=>r && r.kind !== "analysis" && !used.has(r.material);
      const bottle = CommissionPreset.catalog.find(r=>r.material === "金钟灵质瓶" && r.stage === "14-20E");
      const next = available(bottle) ? bottle : CommissionPreset.catalog.find(available);
      if (next) { materials.push(next.id); drawMaterials(); }
    });
    for (const id of ["queue-daily","queue-time"]) $(id).addEventListener("change",markChanged);
    $("queue-save").addEventListener("click",()=>{
      if (!CommissionPreset.validTime($("queue-time").value)) { message("请选择有效的北京时间。"); return; }
      return change("queue/save",{ids:[...selected],time:$("queue-time").value,enabled:$("queue-daily").checked},"队列设置已保存。");
    });
    $("queue-now").addEventListener("click",()=>startOnce([...selected]));
    $("queue-all").addEventListener("click",()=>startOnce([...selected,...(state?.profiles || []).map(p=>p.id).filter(id=>!selected.includes(id))]));
    window.addEventListener("pagehide",clearSecret);
  }
  return {
    sync(supported,token,device,schedules = []) {
      panel().hidden = !supported;
      if (!supported) { if (initialized) this.disconnect(); return; }
      if (!initialized) init();
      secret = token; deviceBusy = busyStates.has(device.state);
      importPlans=schedules.filter(p=>p.preset?.mode==="daily" && p.loginMethod==="password").map(({id,label})=>({id,label}));
      updateControls(); load();
    },
    disconnect() {
      if (!initialized) return;
      secret = null; version++; clearSecret(); updateControls();
    },
  };
})();
