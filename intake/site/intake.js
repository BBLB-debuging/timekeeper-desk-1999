"use strict";
(() => {
  const $=id=>document.getElementById(id);
  const invite=new URLSearchParams(location.hash.slice(1)).get("invite");
  const publicSubmission=invite===null;
  const storageKey="timekeeper-intake:submission";
  const referenceFormat=/^TZ-[0-9A-F]{12}$/;
  let submission;
  function remember(value) {
    submission=value;
    try { sessionStorage.setItem(storageKey,JSON.stringify(value)); } catch {}
  }
  function publicSession() {
    try {
      const value=JSON.parse(sessionStorage.getItem(storageKey));
      if (/^[0-9a-f]{64}$/.test(value?.key) && (!value.reference || referenceFormat.test(value.reference))) return value;
    } catch {}
    return {key:Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("")};
  }
  let catalog=[], selected=[], sending=false;
  const get=id=>catalog.find(row=>row.id===id);
  function status(text,retry=false) {
    $("message").textContent=text; $("message").hidden=false;
    $("receipt-reference").hidden=true;
    $("order").hidden=true; $("retry").hidden=!retry;
    $("public-entry").hidden=true; $("new-order").hidden=true;
  }
  async function call(path,body) {
    const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),cache:"no-store",credentials:"omit",signal:AbortSignal.timeout(15000)});
    const data=await r.json();
    if (!r.ok && r.status!==409 && r.status!==410) throw new Error(data.error || "暂时无法提交，请稍后再试。");
    return data;
  }
  function field(label,values,selectedValue) {
    const wrapper=document.createElement("label"), select=document.createElement("select");
    wrapper.append(label,select);
    select.replaceChildren(...values.map(([value,name])=>new Option(name,value)));
    select.value=selectedValue;
    return [wrapper,select];
  }
  function draw(restoreIndex) {
    const all=$("rows");
    const nodes=selected.map((id,i)=>{
      const row=get(id), blocked=new Set(selected.filter((_,j)=>j!==i).map(id=>get(id).material));
      const groups=[...new Set(catalog.filter(row=>!blocked.has(row.material)).map(row=>row.material))];
      const box=document.createElement("fieldset"), legend=document.createElement("legend"), pair=document.createElement("div");
      legend.textContent="材料 "+(i+1); pair.className="fields";
      const [mat,m]=field("仓库材料或资源",groups.map(g=>[g,g]),row.material);
      const [stage,s]=field("刷取关卡",catalog.filter(r=>r.material===row.material).map(r=>[r.id,r.label]),id);
      m.addEventListener("change",()=>{selected[i]=catalog.find(r=>r.material===m.value).id;draw(i);});
      s.addEventListener("change",()=>{selected[i]=s.value;});
      pair.append(mat,stage); box.append(legend,pair);
      if (selected.length>1) {
        const remove=document.createElement("button");
        remove.className="text"; remove.type="button"; remove.textContent="移除材料 "+(i+1);
        remove.addEventListener("click",()=>{ selected.splice(i,1); draw(Math.min(i,selected.length-1)); });
        box.append(remove);
      }
      return box;
    });
    all.replaceChildren(...nodes); $("add").hidden=selected.length>=3;
    if (restoreIndex!==undefined) nodes[restoreIndex]?.querySelector("select")?.focus();
  }
  function stateMessage(state,reference,error) {
    if (state==="submitted") {
      if (publicSubmission && referenceFormat.test(reference)) {
        remember({...submission,reference});
        status((error || "委托已提交审核。")+" 管理员可以在本机工作台用此单号导入并审核。");
        $("reference-value").textContent=reference;
        $("receipt-reference").hidden=false;
        $("copy-reference").textContent="复制单号";
        $("new-order").hidden=false;
      } else status(error || "委托已提交审核。请联系管理员核对接单情况及服务时长。");
      return true;
    }
    if (state==="expired") { status("这份邀请已过期或无效，请通过公开入口填写委托。"); $("public-entry").hidden=false; return true; }
    return false;
  }
  async function start() {
    if (!publicSubmission && !/^[0-9a-f]{64}$/.test(invite)) {
      stateMessage("expired"); return;
    }
    status(publicSubmission?"正在读取委托表单…":"正在核对邀请…");
    try {
      if (publicSubmission) {
        remember(submission || publicSession());
        if (submission.reference && stateMessage("submitted",submission.reference)) return;
      } else {
        const data=await call("/api/check",{invite});
        if (stateMessage(data.state)) return;
        if (data.state!=="pending") throw new Error();
      }
      if (!catalog.length) {
        const res=await fetch("/materials.json",{signal:AbortSignal.timeout(12000)});
        if (!res.ok) throw new Error();
        catalog=await res.json();
        selected=[catalog.find(row=>row.id==="110904:13-20E").id];
        draw();
      }
      $("message").hidden=true; $("order").hidden=false;
    } catch { status("暂时无法读取委托表单，请检查网络后重试。",true); }
  }
  $("add").addEventListener("click",()=>{
    if (selected.length>=3) return;
    const used=new Set(selected.map(id=>get(id).material));
    const next=catalog.find(r=>r.id==="110804:14-20E" && !used.has(r.material)) || catalog.find(r=>!used.has(r.material));
    if (next) { selected.push(next.id);draw(selected.length-1); }
  });
  $("budget").addEventListener("change",()=>{$("count").disabled=$("count-field").hidden=$("budget").value==="all";});
  $("floor").replaceChildren(...Array.from({length:8},(_,i)=>new Option(i===7?"全部七个星球均可自动挑战":"从 EX-"+(i+1)+" 起手动接手",String(i+1))));
  $("floor").value="5";
  $("limbo").addEventListener("change",()=>{$("boundary").hidden=!$("limbo").checked;});
  $("retry").addEventListener("click",start);
  $("copy-reference").addEventListener("click",async()=>{
    try {
      await navigator.clipboard.writeText($("reference-value").textContent);
      $("copy-reference").textContent="已复制";
    } catch {
      const range=document.createRange();
      range.selectNodeContents($("reference-value"));
      const selection=getSelection();
      selection.removeAllRanges(); selection.addRange(range);
      $("copy-reference").textContent="单号已选中，可手动复制";
    }
  });
  $("new-order").addEventListener("click",()=>{
    try { sessionStorage.removeItem(storageKey); } catch {}
    submission=null;
    $("order").reset(); $("boundary").hidden=true; $("count").disabled=$("count-field").hidden=false;
    $("floor").value="5"; $("error").hidden=true;
    selected=[catalog.find(row=>row.id==="110904:13-20E")?.id].filter(Boolean);
    if (selected.length) draw();
    start();
  });
  $("order").addEventListener("submit",async event=>{
    event.preventDefault();
    if (sending || $("order").hidden || !$("consent").checked || !$("order").reportValidity()) return;
    sending=true; $("submit").disabled=true; $("error").hidden=true;
    const preset={targetIds:[...selected],budget:$("budget").value,
      count:$("budget").value==="all"?999:Number($("count").value),limboFrom:$("limbo").checked?Number($("floor").value):null};
    if ($("story-progress").checked) preset.storyProgress=true;
    try {
      const result=publicSubmission ? await call("/api/public/submit",{submissionKey:submission.key,preset}) : await call("/api/submit",{invite,preset});
      if (!stateMessage(result.state,result.reference,result.error)) throw new Error(result.error);
    } catch (error) {
      $("error").hidden=false;
      $("error").textContent=error.name==="TypeError" || error.name==="TimeoutError"
        ? "未收到提交回执。可以用相同设置重试，工作台只会接收一次。"
        : error.message || "暂时无法提交，请稍后重试。";
    } finally { sending=false; $("submit").disabled=false; }
  });
  start();
})();
