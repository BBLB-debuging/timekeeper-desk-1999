"use strict";

// The editor, saved plans and older order links share the game's identifiers.
const CommissionPreset = (() => {
  const catalog = window.TimekeeperMaterials.targets;
  const lookup = id => TimekeeperPicker.get(id);
  const canSchedule = run => ["daily", "limbo", "silence"].includes(run?.mode) && run.limbo?.testFloor === undefined;
  function validTime(value) { return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value); }
  function normalize(run, allowExtra = true) {
    if (!run || typeof run !== "object") return null;
    const { mode, count, candy } = run;
    if (run?.silence !== undefined && (typeof run.silence !== "boolean" || run.mode !== "daily")) return null;
    if (run.storyProgress !== undefined && (typeof run.storyProgress !== "boolean" || (run.storyProgress && mode !== "daily"))) return null;
    const limbo = run.limbo?.enabled === true && Number.isInteger(run.limbo.manualFrom) &&
      run.limbo.manualFrom >= 1 && run.limbo.manualFrom <= 8 ? { enabled: true, manualFrom: run.limbo.manualFrom } : null;
    if (run.limbo && (!limbo || !["daily","limbo"].includes(mode))) return null;
    if (run.closeEmulator !== undefined && (typeof run.closeEmulator !== "boolean" ||
        (run.closeEmulator && !["daily","limbo","chapterOne","silence"].includes(mode)))) return null;
    if (run.limbo?.testFloor !== undefined) {
      const floor = run.limbo.testFloor;
      if (mode !== "limbo" || !Number.isInteger(floor) || floor < 1 || floor >= limbo.manualFrom) return null;
      limbo.testFloor = floor;
    }
    if (run?.mode === "silence") {
      if (run.candy !== false || run.count !== undefined || run.limbo || run.extra || run.target || run.targets || run.targetId || run.targetIds || run.stage || run.reviewStage) return null;
      return {mode:"silence", candy:false, ...(run.closeEmulator ? {closeEmulator:true} : {})};
    }
    if (mode === "lucidscape") {
      if (candy!==false || run.count || run.target || run.targets || run.targetIds || run.extra || run.limbo || run.scheduled || run.closeEmulator) return null;
      return {mode,candy:false};
    }
    if (mode === "exploration") {
      if (candy !== false || run.targetId || run.targetIds || run.target || run.targets || run.extra || run.scheduled ||
          run.count || run.stage || run.difficulty || run.closeEmulator) return null;
      return {mode,candy:false};
    }
    if (mode === "chapterOne") {
      if (candy !== false || run.targetId || run.targetIds || run.target || run.targets || run.extra || run.scheduled) return null;
      return {mode,candy:false,...(run.closeEmulator ? {closeEmulator:true} : {})};
    }
    if (mode === "limbo") {
      if (!limbo || (candy !== undefined && candy !== false)) return null;
      return run.closeEmulator ? { mode, limbo, candy:false, closeEmulator:true } : { mode, limbo, candy:false };
    }
    if (!Number.isInteger(count) || count < 1 || count > 999 || typeof candy !== "boolean") return null;
    if (mode === "daily") {
      const legacy = !Array.isArray(run.targetIds);
      const ids = legacy ? [run.targetId] : run.targetIds;
      if (candy || !ids.length || ids.length > 3 || !ids.every(id => lookup(id))) return null;
      const rows = ids.map(lookup);
      if (new Set(rows.map(row => row.material)).size !== ids.length) return null;
      const analysis = rows.some(row => row.kind === "analysis");
      if (analysis && !(ids.length === 1 && count === 2 && run.budget !== "all")) return null;
      const result = { mode, targetId: ids[0], count, candy: false, budget: run.budget === "all" && count === 999 ? "all" : "count" };
      if (run.closeEmulator === true) result.closeEmulator = true;
      if (run.storyProgress) result.storyProgress = true;
      if (!analysis) result.targetIds = [...ids];
      if (limbo) result.limbo = limbo;
      if (run.silence) result.silence = true;
      if (run.extra) {
        if (!allowExtra || !["target","mainline","current","rerun"].includes(run.extra.mode) || run.extra.candy) return null;
        const extra = normalize(run.extra, false);
        if (!extra || lookup(extra.targetId)?.kind === "analysis") return null;
        result.extra = extra;
      }
      return result;
    }
    if (mode === "target" && !candy && lookup(run.targetId) && (lookup(run.targetId).kind !== "analysis" || count <= 2)) {
      return { mode, count, candy, targetId: run.targetId };
    }
    if (mode === "mainline" && timekeeperStages.includes(run.stage)) return { mode, count, candy, stage: run.stage };
    if (["current","rerun"].includes(mode) && ["故事","艰难","意外"].includes(run.difficulty)) return { mode, count, candy, difficulty: run.difficulty };
    return null;
  }
  function forWorker(run) {
    const result = { ...run };
    const toTarget = id => { const { kind, stage } = lookup(id); return { id, kind, stage }; };
    if (run.targetId) {
      result.target = toTarget(run.targetId);
      delete result.targetId;
    }
    if (run.targetIds) {
      result.targets = run.targetIds.map(toTarget);
      delete result.targetIds;
    }
    if (run.extra) result.extra = forWorker(run.extra);
    return result;
  }
  function describe(run) {
    if (run.mode === "silence") return "无声综合征 · 一局演绎";
    if (run.mode === "lucidscape") return "本期醒梦域挑战与酬劳";
    if (run.mode === "exploration") return "当期活动 · 探索模式";
    if (run.mode === "chapterOne") return "常驻主线第一章 · 在我们的时代里";
    if (run.mode === "limbo") return run.limbo.testFloor ? `深眠域 · 单次重置并挑战 EX-${run.limbo.testFloor}` : "深眠域 · 第一编队 / 第二编队";
    if (run.mode === "daily") return (run.targetIds || [run.targetId]).map(id => lookup(id).label).join(" → ");
    if (run.mode === "target") return lookup(run.targetId).label;
    if (run.mode === "mainline") return timekeeperStageLabel(run.stage);
    return (run.mode === "current" ? "当期活动" : "复刻活动") + " · " + run.difficulty;
  }
  function stageChoices(mode, asExtra) {
    if (mode === "target") return catalog.filter(row => !asExtra || row.kind !== "analysis").map(row => [row.id,row.label]);
    if (mode === "mainline") return [...timekeeperStages].sort((a,b) => a.localeCompare(b,"en",{numeric:true}))
      .map(id => [id,timekeeperStageLabel(id)]);
    return ["故事","艰难","意外"].map(name => [name,name]);
  }
  return { normalize, forWorker, canSchedule, validTime, describe, catalog, stageChoices };
})();
