"use strict";
(() => {
  const settings = document.getElementById("startup-settings");
  if (!settings || location.origin !== "http://127.0.0.1:4799") return;
  const item = id => document.getElementById(id);
  const toggle = item("startup-toggle"), wake = item("emulator-wakeup"), emulator = item("launch-mumu");
  let enabled, busy = false;
  async function api(route, change) {
    const options = {cache:"no-store",signal:AbortSignal.timeout(50000)};
    if (change !== undefined) {
      const status = await fetch("/api/status",{cache:"no-store",signal:AbortSignal.timeout(5000)});
      if (!status.ok) throw new Error("无法连接本机执行器。");
      const { token } = await status.json();
      Object.assign(options,{method:"POST",headers:{"Content-Type":"application/json","X-Timekeeper-Token":token},body:JSON.stringify(change)});
    }
    const response = await fetch("/api/" + route,options);
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || "本机设置未生效。");
    return value;
  }
  function buttons() {
    toggle.disabled = busy || typeof enabled !== "boolean";
    wake.disabled = emulator.disabled = busy;
    toggle.textContent = enabled ? "关闭 Windows 登录自启" : "启用 Windows 登录自启";
  }
  async function load() {
    if (!settings.open || busy) return;
    busy = true; buttons();
    item("startup-controls").hidden = false;
    try {
      const [startup, device] = await Promise.allSettled([api("startup"),api("emulator/preferences")]);
      if (startup.status === "fulfilled") {
        enabled = startup.value.enabled;
        item("startup-hint").textContent = enabled ? "已启用。下次登录 Windows 时会自动启动本机执行器。" : "Windows 登录自启已关闭。可随时双击启动器打开执行台。";
      } else { enabled = undefined; item("startup-hint").textContent = startup.reason.message; }
      if (device.status === "fulfilled") {
        wake.checked = device.value.launchWhenDue;
        item("emulator-wakeup-row").hidden = false;
      }
    } finally { busy = false; buttons(); }
  }
  async function change(route, body) {
    if (busy) return;
    busy = true; buttons();
    item("startup-action-result").textContent = "正在处理…";
    try {
      const data = await api(route,body);
      item("startup-action-result").textContent = data.message || "设置已保存。";
    } catch (e) { item("startup-action-result").textContent = e.message || "连接执行器失败。"; }
    finally { busy = false; buttons(); await load(); }
  }
  toggle.addEventListener("click",() => change("startup",{enabled:!enabled}));
  wake.addEventListener("change",() => change("emulator/preferences",{launchWhenDue:wake.checked}));
  emulator.addEventListener("click",() => change("emulator/start",{}));
  settings.addEventListener("toggle",load);
  load();
})();
