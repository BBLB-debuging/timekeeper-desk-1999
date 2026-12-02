"use strict";

(() => {
  const storageKey = "timekeeper-office:orders:v1";
  const archive = document.getElementById("orders");
  const list = document.getElementById("archive-orders");
  const taskNames = {
    loginDaily:"登录与签到", freeAnalysis:"意志解析 07", farmMaterial:"材料刷取",
    collectWilderness:"收取荒原产出", taskRewards:"每日与每周活跃奖励",
    passRewards:"吼吼点唱机与专注嘉奖", exitGame:"退出游戏", stamina:"消耗活性",
    will:"意志解析", wilderness:"收取荒原产出", rewards:"领取日常任务奖励",
    mail:"领取邮件奖励", jukebox:"领取吼吼点唱机奖励", dream:"深眠域挑战", event:"活动关卡刷取",
  };
  const formatDate = new Intl.DateTimeFormat("zh-CN", {timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit"});
  function text(tag, value, className) {
    const node = document.createElement(tag);
    node.textContent = value;
    if (className) node.className = className;
    return node;
  }

  function download(order) {
    const file = new Blob([JSON.stringify({schema:1, order}, null, 2)], {type:"application/json"});
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = order.id + ".json";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function archivedOrder(order) {
    const record = document.createElement("details");
    record.className = "archive-record";
    record.id = "record-" + order.id;
    const date = Date.parse(order.updatedAt);
    record.append(text("summary", order.name + (Number.isFinite(date) ? " · " + formatDate.format(date) : "")));
    const body = document.createElement("div");
    body.className = "archive-body";
    const metadata = [order.server, order.alias, order.deadline && "期望 " + order.deadline];
    if (order.frequency === "daily") metadata.push("每日 " + (order.time || "12:00") + "（北京时间）");
    body.append(text("p", metadata.filter(Boolean).join(" · "), "muted"));
    const tasks = document.createElement("ul");
    for (const task of order.tasks) {
      if (!task || typeof task.id !== "string") continue;
      const label = Object.hasOwn(taskNames,task.id) ? taskNames[task.id] : task.id;
      tasks.append(text("li", (task.done ? "已勾选 · " : "未勾选 · ") + label + (task.detail ? " · " + task.detail : "")));
    }
    body.append(tasks);
    if (order.notes) body.append(text("p", order.notes, "archive-note"));
    const exportButton = text("button", "导出这份清单", "text-button");
    exportButton.type = "button";
    exportButton.addEventListener("click", () => download(order));
    body.append(exportButton);
    record.append(body);
    return record;
  }

  function restoreRoute() {
    if (archive.hidden || !/^#orders(?:\/|$)/.test(location.hash)) return;
    archive.open = true;
    const selected = document.getElementById("record-" + location.hash.slice("#orders/".length));
    if (selected) selected.open = true;
    (selected || archive).scrollIntoView({block:"start"});
  }

  function readArchive() {
    let orders;
    try { orders = JSON.parse(localStorage.getItem(storageKey)); } catch { orders = null; }
    const records = Array.isArray(orders) ? orders.filter(order =>
      order && /^TK-[A-F0-9]{16}$/.test(order.id) && typeof order.name === "string" && Array.isArray(order.tasks)) : [];
    const opened = new Set([...list.children].filter(item => item.open).map(item => item.id));
    list.replaceChildren(...records.map(order => {
      const record = archivedOrder(order);
      record.open = opened.has(record.id);
      return record;
    }));
    archive.hidden = records.length === 0;
    document.getElementById("archive-title").textContent = "旧版委托记录（" + records.length + "）";
    restoreRoute();
  }

  window.addEventListener("hashchange", restoreRoute);
  window.addEventListener("storage", event => {
    if (event.key === storageKey || event.key === null) readArchive();
  });
  readArchive();
})();
