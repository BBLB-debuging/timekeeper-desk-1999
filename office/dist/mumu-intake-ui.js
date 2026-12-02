"use strict";
const TimekeeperIntake=(()=>{
  let token, initialized=false, reading=false, sending=false, generation=0, collapsedReadAt=0;
  let data={profiles:[],cards:[]}, profileKey="", rowsKey="", limit=12, editing=null, targets=[];
  const states={pending:"等待填写",received:"待审核",approved:"已批准",applied:"历史已同步",rejected:"已拒绝",expired:"已过期",cancelled:"已取消"};
  const note=text=>{$("intake-note").textContent=text || "";};
  const current=id=>data.cards.find(c=>c.id===id);
  const fmtTerm=c=>c.serviceTerm?.fromDay && c.serviceTerm?.untilDay ?
    "有效期 "+c.serviceTerm.fromDay+" 至 "+c.serviceTerm.untilDay+"（北京时间）" : "";
  const choice=(p)=>new Option(p.label,p.id);

  async function request(route,body,base="/api/intake") {
    const options={cache:"no-store",signal:AbortSignal.timeout(20000)};
    if (body!==undefined) Object.assign(options,{method:"POST",headers:{"Content-Type":"application/json","X-Timekeeper-Token":token},body:JSON.stringify(body)});
    const r=await fetch(base+route,options),v=await r.json();
    if (!r.ok) throw new Error(v.error||"操作未完成。");
    return v;
  }
  function selectProfile(id,placeholder,preferred) {
    const select=$(id);
    const canCreate=editing?.state==="received";
    select.replaceChildren(new Option(placeholder,""),...data.profiles.map(choice),
      ...(canCreate?[new Option("＋ 录入新账号","new")]:[]));
    select.value=data.profiles.some(p=>p.id===preferred)?preferred:canCreate && (preferred==="new" || !data.profiles.length)?"new":"";
  }
  function clearLogin() {
    $("intake-account").value=$("intake-password").value="";
    $("intake-account-consent").checked=false;
  }
  function fields() {
    $("intake-count").disabled=$("intake-count-row").hidden=$("intake-budget").value!=="count";
    $("intake-floor").disabled=$("intake-floor-row").hidden=!$("intake-limbo").checked;
    $("intake-days").disabled=$("intake-days-row").hidden=$("intake-period").value!=="custom";
    $("intake-add-material").hidden=targets.length>=3;
    if (!editing) return;
    const latest=current(editing.id), stale=!latest || latest.revision!==editing.revision || latest.state!==editing.state;
    const hasAccount=data.profiles.some(p=>p.id===$("intake-review-profile").value);
    const creating=editing.state==="received" && $("intake-review-profile").value==="new";
    $("intake-login").hidden=!creating;
    $("intake-login").disabled=!creating || sending || stale || !token;
    $("intake-review-profile").disabled=sending || editing.state==="approved";
    $("intake-reload").hidden=!stale || !latest || !["received","approved"].includes(latest.state);
    $("intake-approve").disabled=sending || !token || stale || !hasAccount;
    $("intake-editor-message").textContent=stale ? "此委托已被更新。重新载入后可按最新内容审核。" :
      creating ? "先保存本单使用的登录账号。" : !hasAccount ? "请选择已保存的账号，或选择「录入新账号」。" : fmtTerm(latest);
  }
  function materialRows(focus) {
    const rows=targets.map((id,i)=>{
      const excluded=new Set(targets.filter((_,j)=>j!==i).map(v=>TimekeeperPicker.get(v)?.material));
      const label=elem("label","材料 "+(i+1)+" · 刷取关卡"),select=elem("select");
      const options=CommissionPreset.catalog.filter(r=>r.kind!=="analysis" && !excluded.has(r.material));
      select.replaceChildren(...options.map(r=>new Option(r.label,r.id)));
      select.value=id;
      select.addEventListener("change",()=>{targets[i]=select.value;materialRows(i);});
      label.append(select);
      const row=elem("div",undefined,"local-material-row");row.append(label);
      if (targets.length>1) row.append(actionButton("移除材料 "+(i+1),()=>{
        targets.splice(i,1);materialRows(Math.min(i,targets.length-1));
      }));
      return {row,select};
    });
    $("intake-materials").replaceChildren(...rows.map(r=>r.row));
    if (focus!==undefined) rows[focus]?.select.focus();
    fields();
  }
  function openEditor(c) {
    if (!c || !Number.isSafeInteger(c.revision) || !["received","approved"].includes(c.state) || !c.preset) return;
    const p=c.preset;
    if (!Array.isArray(p.targetIds) || !p.targetIds.length || p.targetIds.some(id=>!TimekeeperPicker.get(id))) {
      note("这份委托含有当前材料目录无法核对的关卡，请联系号主。");return;
    }
    editing={id:c.id,revision:c.revision,state:c.state}; targets=[...p.targetIds];
    clearLogin();$("intake-account-label").value=c.reference || c.label || "";
    const approved=c.state==="approved";
    const alias=c.accountAlias?.normalize("NFC").trim();
    let preferred=c.profileId;
    if (!preferred && alias && !approved) {
      const prior=new Set(data.cards.filter(card=>card.state==="approved" && card.accountAlias?.normalize("NFC").trim()===alias).map(card=>card.profileId));
      const matches=data.profiles.filter(profile=>prior.has(profile.id) || profile.label.normalize("NFC").trim()===alias);
      if (matches.length===1) preferred=matches[0].id;
    }
    $("intake-editor-title").textContent=(approved?"修改已批准委托":"审核委托")+" · "+(c.reference || c.label);
    $("intake-editor-alias").hidden=!c.accountAlias;
    $("intake-editor-alias").textContent=c.accountAlias?"游戏角色名 / UID："+c.accountAlias+(preferred && !c.profileId?"。已预选唯一匹配的本机档案，请核对。":""):"";
    $("intake-approve").textContent=approved?"保存审批修改":"批准委托";
    $("intake-review-profile").disabled=approved;
    selectProfile("intake-review-profile","选择账号档案",preferred);
    $("intake-budget").value=p.budget;$("intake-count").value=String(p.budget==="all"?1:p.count);
    $("intake-story").checked=p.storyProgress===true;
    $("intake-limbo").checked=p.limboFrom!==null;$("intake-floor").value=String(p.limboFrom??5);
    const canKeepTerm=approved && !c.serviceExpired;
    $("intake-keep").hidden=$("intake-keep").disabled=!canKeepTerm;
    $("intake-period").value=canKeepTerm?"keep":"30d";$("intake-days").value="30";
    $("intake-editor").hidden=false;materialRows();drawList();note("");$("intake-editor-title").focus();
  }
  function closeEditor() {
    clearLogin();editing=null;targets=[];$("intake-editor").hidden=true;rowsKey="";drawList();
  }
  function drawList() {
    const received=data.cards.filter(c=>c.state==="received").length;
    $("intake-title").textContent="外来委托审批"+(received?" · "+received+" 份待审核":"");
    $("intake-items").hidden=Boolean(editing);
    $("intake-import").hidden=Boolean(editing);
    $("intake-search-row").hidden=Boolean(editing) || data.cards.length<2;
    if (editing) {$("intake-more").hidden=true;return;}
    if (data.cards.length<2) {$("intake-search").value="";$("intake-filter").value="all";}
    const term=$("intake-search").value.trim().toLowerCase(), filter=$("intake-filter").value || "all";
    const cards=[...data.cards].reverse().filter(c=>
      (filter==="all" || c.state===filter) && [c.reference,c.label,c.accountAlias].some(v=>String(v||"").toLowerCase().includes(term)));
    cards.sort((a,b)=>Number(b.state==="received")-Number(a.state==="received"));
    $("intake-more").hidden=cards.length<=limit;
    const visible=cards.slice(0,limit), signature=JSON.stringify([visible,data.profiles,term,filter]);
    if (signature===rowsKey) return;
    rowsKey=signature;
    const rows=visible.map(c=>{
      const row=elem("article",undefined,"queue-row"),label=c.label || c.reference || "号主委托";
      row.id="intake-row-"+c.id;row.tabIndex=-1;
      row.append(elem("strong",label+" · "+(c.state==="approved" && c.serviceExpired?"服务已到期":states[c.state]||c.state)));
      const profile=data.profiles.find(p=>p.id===c.profileId);
      const meta=[c.reference && c.reference!==label && "编号 "+c.reference,c.accountAlias && "游戏角色名 / UID："+c.accountAlias,profile?.label,fmtTerm(c)].filter(Boolean);
      if (meta.length) row.append(elem("p",meta.join(" · "),"muted"));
      if (c.preset) {
        const p=c.preset;
        const stages=p.targetIds?.map(id=>TimekeeperPicker.get(id)?.label || "目录已更新") || [];
        row.append(elem("p",[p.storyProgress && "当期主线",stages.join(" → "),p.budget==="all"?"刷完现有活性":"合计 "+p.count+" 次",p.limboFrom!=null && "追加深眠"].filter(Boolean).join(" · "),"muted"));
      }
      if (c.serviceExpired) row.append(elem("p","续期后可恢复每日执行。","muted"));
      else if (c.message) row.append(elem("p",c.message,"muted"));
      if (["received","approved"].includes(c.state) && Number.isSafeInteger(c.revision))
        row.append(actionButton(c.state==="received"?"审核委托":"修改已批准委托",()=>openEditor(current(c.id))));
      if (["pending","received"].includes(c.state)) {
        const verb=c.state==="pending"?"取消邀请":"拒绝委托";
        row.append(actionButton(verb,()=>{
          if (window.confirm(verb+"「"+label+"」？")) return change("/cancel",{id:c.id,revision:c.revision});
        }));
      }
      return row;
    });
    if (!rows.length) rows.push(elem("p",data.cards.length?"没有符合筛选条件的委托。":"尚未收到号主委托。","muted"));
    $("intake-items").replaceChildren(...rows);
  }
  function draw(snapshot) {
    if (!Array.isArray(snapshot?.profiles) || !Array.isArray(snapshot.cards)) throw new Error("收件回执格式无效。");
    data=snapshot;
    $("intake-public").hidden=$("intake-public-copy").hidden=!snapshot.site;
    if (snapshot.site) $("intake-public").href=snapshot.site+"/";
    const keys=JSON.stringify(data.profiles);
    if (keys!==profileKey) {
      if (editing) selectProfile("intake-review-profile","选择账号档案",$("intake-review-profile").value);
      profileKey=keys;
    }
    drawList();fields();
    if (data.problem) note(data.problem);
  }
  async function load(force=false) {
    const hidden=!$("intake-panel").open;
    if (!token || reading || sending || (!force && hidden && Date.now()-collapsedReadAt<30000)) return;
    if (hidden) collapsedReadAt=Date.now();
    const snapshot=generation;reading=true;
    try {const data=await request("");if(snapshot===generation)draw(data);}
    catch {if (snapshot===generation) note("无法读取本机的号主委托。");}
    finally {reading=false;}
  }
  async function change(route,body) {
    if (sending || !token) return;
    sending=true;generation++;fields();
    $("intake-import-button").disabled=$("intake-refresh").disabled=true;
    try {
      const result=await request(route,body);
      if (route==="/import") {
        draw(result);
        const card=current(body.reference);
        if (!card) {note("未收到此单的本机记录，请检查同步。");return;}
        if (["received","approved"].includes(card.state)) openEditor(card);
        else {
          $("intake-search").value=card.reference;$("intake-filter").value="all";drawList();
          $("intake-row-"+card.id)?.focus();
          note("委托 "+card.reference+" 已有记录，当前状态为「"+(states[card.state]||card.state)+"」。");
        }
      } else {
        if (route==="/apply") closeEditor();
        draw(result);note(result.problem || (route==="/refresh"?"已检查同步。":route==="/cancel"?"已处理。":"审批设置已保存。"));
      }
    } catch(e) {note(e.name==="TypeError" || e.name==="TimeoutError"?"未收到回执，请检查同步状态再决定是否重试。":e.message);}
    finally {sending=false;$("intake-import-button").disabled=$("intake-refresh").disabled=false;fields();await load(true);}
  }
  async function saveAccount() {
    fields();
    if (!editing || $("intake-login").disabled) return;
    const label=$("intake-account-label").value.trim(), account=$("intake-account").value.trim(), password=$("intake-password").value;
    if (!label || !account || !password) {note("请填齐档案备注、官服账号和密码。");return;}
    if (data.profiles.some(p=>p.label===label)) {note("这个档案备注已存在，请选择已有账号或修改备注。");return;}
    const budget=$("intake-budget").value;
    const run=CommissionPreset.normalize({mode:"daily",targetIds:[...targets],budget,
      count:budget==="all"?999:Number($("intake-count").value),candy:false,closeEmulator:true,
      ...($("intake-story").checked?{storyProgress:true}:{}),
      ...($("intake-limbo").checked?{limbo:{enabled:true,manualFrom:Number($("intake-floor").value)}}:{})});
    if (!run) {note("请先核对材料关卡和刷取次数。");return;}
    sending=true;generation++;fields();
    try {
      const result=await request("/profiles/save",{label,account,password,sdkConsent:$("intake-account-consent").checked,
        preset:CommissionPreset.forWorker(run)},"/api");
      clearLogin();
      const saved=result.profiles.find(p=>p.label===label);
      if (!saved) throw new Error("已收到保存回执，请重新核对档案列表。");
      draw({...data,profiles:result.profiles.map(({id,label})=>({id,label}))});
      selectProfile("intake-review-profile","选择账号档案",saved.id);
      note("本机已保存并选用此账号。核对任务和期限后，点击「批准委托」。");
    } catch(e) {note(e.name==="TimeoutError" || e.name==="TypeError"?"未收到保存回执，请先在账号列表核对是否已经保存。":e.message);}
    finally {sending=false;fields();await load(true);}
  }
  async function copy(url,input) {
    try {await navigator.clipboard.writeText(url);note("链接已复制。");}
    catch {if (input){input.focus();input.select();}note(input?"请复制已选中的链接。":"公开填单地址为 "+url);}
  }
  function bind() {
    $("intake-floor").replaceChildren(...Array.from({length:8},(_,i)=>new Option(i===7?"允许挑战全部七个星球":"从 EX-"+(i+1)+" 起手动",String(i+1))));
    $("intake-panel").addEventListener("toggle",()=>load(true));
    $("intake-import").addEventListener("submit",e=>{
      e.preventDefault();
      const reference=$("intake-reference").value.trim().toUpperCase();
      if (!/^TZ-[0-9A-F]{12}$/.test(reference)) {note("请输入 TZ- 开头、后接 12 位字母数字的完整委托编号。");$("intake-reference").focus();return;}
      $("intake-reference").value=reference;
      return change("/import",{reference});
    });
    $("intake-save-account").addEventListener("click",saveAccount);
    $("intake-refresh").addEventListener("click",()=>change("/refresh",{}));
    $("intake-public-copy").addEventListener("click",()=>copy($("intake-public").href));
    $("intake-back").addEventListener("click",()=>{if (!sending) closeEditor();});
    $("intake-reload").addEventListener("click",()=>{if (editing && !sending) openEditor(current(editing.id));});
    $("intake-review-profile").addEventListener("change",()=>{clearLogin();fields();});
    for (const id of ["intake-budget","intake-limbo","intake-period"]) $(id).addEventListener("change",fields);
    window.addEventListener("pagehide",clearLogin);
    for (const id of ["intake-filter","intake-search"]) $(id).addEventListener(id==="intake-search"?"input":"change",()=>{limit=12;drawList();});
    $("intake-more").addEventListener("click",()=>{limit+=12;drawList();});
    $("intake-add-material").addEventListener("click",()=>{
      if (!editing || targets.length>=3) return;
      const used=new Set(targets.map(id=>TimekeeperPicker.get(id)?.material));
      const next=CommissionPreset.catalog.find(r=>r.kind!=="analysis" && !used.has(r.material));
      if (next) {targets.push(next.id);materialRows(targets.length-1);}
    });
    $("intake-editor").addEventListener("submit",e=>{
      e.preventDefault();if (!editing || sending || $("intake-editor").hidden) return;
      fields();if ($("intake-approve").disabled) return;
      const budget=$("intake-budget").value,count=budget==="all"?999:Number($("intake-count").value);
      const period=$("intake-period").value==="custom"?Number($("intake-days").value):$("intake-period").value;
      if (!Number.isSafeInteger(count) || count<1 || count>999 || !(["30d","6m","keep"].includes(period) ||
          (Number.isSafeInteger(period) && period>=1 && period<=366))) {note("请核对服务天数和刷取次数。");return;}
      const preset={targetIds:[...targets],budget,count,limboFrom:$("intake-limbo").checked?Number($("intake-floor").value):null};
      if ($("intake-story").checked) preset.storyProgress=true;
      return change("/apply",{id:editing.id,revision:editing.revision,profileId:$("intake-review-profile").value,period,preset});
    });
  }
  return {sync(enabled,secret) {
    $("intake-panel").hidden=!enabled;token=enabled?secret:null;
    if (!token) {if(initialized) clearLogin();return;}
    if (!initialized) {initialized=true;bind();}
    load();
  }};
})();
