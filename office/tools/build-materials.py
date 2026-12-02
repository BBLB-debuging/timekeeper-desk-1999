"""Build the public warehouse catalogue from a local CN config snapshot and M9A.

Usage: python tools/build-materials.py CN_JSON_DIR M9A_DIR
CN files: item, currency, chapter, episode, jump, reward and reward_group (JSON).
The expected revision and the display algorithm are linked from the audit page.
"""
import argparse
from collections import defaultdict
from functools import cache
from html import escape
import json
from pathlib import Path

REVISION = "cc117ec96d602dd7113e346026bda457ba881a94"
BASE = f"https://github.com/St-Pavlov-Foundation/re1999-data/blob/{REVISION}/data"
DIST = Path(__file__).resolve().parents[1] / "dist"
FAMILIES = {401: "LP", 501: "MA", 601: "Psychube", 701: "ME", 702: "SL", 703: "SS", 704: "BW"}
PROB = {"guding": 1, "dagailv": 2, "gailv": 3, "jixiaogailv": 4, "xiaogailv": 5}
RATES = ["首通", "固定", "大概率", "概率", "极小概率", "小概率"]
MATERIAL_TYPES = {11, 12, 18, 19}  # character growth, resonance, polarization, wilderness growth


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def by_id(rows, key="id"):
    return {row[key]: row for row in rows}


def build(config_dir, m9a_dir):
    tables = {t: read(config_dir / (t + ".json")) for t in
              ["item", "currency", "chapter", "episode", "jump", "reward", "reward_group"]}
    episodes = by_id(tables["episode"])
    chapters = by_id(tables["chapter"])
    jumps = by_id(tables["jump"])
    rewards = by_id(tables["reward"], "reward_id")
    groups = defaultdict(list)
    for row in tables["reward_group"]:
        groups[row["group"]].append(row)
    drop_index = read(m9a_dir / "data/combat/drop_index.json")

    @cache
    def depth(eid):
        if eid not in episodes or not eid:
            return 0
        return depth(episodes[eid]["preEpisode"]) + 1

    numbers = {}
    for chapter in chapters.values():
        if chapter["type"] != 1:
            continue
        rows = [ep for ep in episodes.values() if ep["chapterId"] == chapter["id"] and ep["type"] != 6]
        for n, ep in enumerate(sorted(rows, key=lambda e: depth(e["id"])), 1):
            numbers[ep["id"]] = n

    def location(ep):
        if not ep.get("canUseRecord") or not ep.get("battleId"):
            return None
        ch = chapters[ep["chapterId"]]
        if ch["id"] in FAMILIES:
            level = ep["id"] % 100
            code = f'{FAMILIES[ch["id"]]}-{level:02}'
            kind = {6: "analysis", 7: "insight"}.get(ch["type"], "resource")
            name = ep["name"] if kind == "insight" else f'{ch["name"]} {level:02}'
            if kind == "insight":
                name = name.replace(ch["name"], ch["name"] + " ", 1)
            return code, name, kind, ""
        if ch["type"] not in (1, 2) or not 101 <= ch["id"] <= 214:
            return None
        hard = ch["type"] == 2
        story = episodes[ep["preEpisode"]] if hard else ep
        if story["id"] not in numbers:
            return None
        n = f'{story["chapterId"] - 100}-{numbers[story["id"]]}'
        difficulty = "厄险" if hard else "故事"
        return n + ("E" if hard else "G"), n + " " + story["name"], "mainline", difficulty

    # MaterialTipView first lists explicit jumps; DungeonConfig.getMaterialSource
    # then appends labelled reward groups in episode config order (not all drops).
    extended = defaultdict(list)
    for ep in episodes.values():
        if chapters[ep["chapterId"]]["type"] not in (1, 2, 28):
            continue
        reward = rewards.get(ep["reward"], {})
        for slot in range(1, 9):
            group = reward.get(f"rewardGroup{slot}", "").split(":")[0]
            for row in groups.get(group, ()):
                if row["materialType"] == 1 and row["label"] != "none":
                    extended[row["materialId"]].append((ep, PROB[row["label"]], "仓库追加来源"))

    items, targets = [], []

    def add_target(owner, name, ep, rate, source, reason):
        stage, title, kind, difficulty = location(ep)
        label = name + " · " + title if name != "意志解析" else title
        if difficulty:
            label += " · " + difficulty
        row = dict(id=f"{owner}:{stage}", material=name, stage=stage, title=title, kind=kind,
                   mode="mainline" if kind == "mainline" else "resource", difficulty=difficulty,
                   label=label, source=source, episodeId=ep["id"], probability=rate, reason=reason)
        targets.append(row)
        return row["id"]

    for item in tables["item"]:
        candidates, alternatives = {}, []
        for spec in filter(None, item["sources"].split("|")):
            jump_id, _, rate = spec.partition("#")
            jump = jumps[int(jump_id)]
            view, _, param = jump["param"].partition("#")
            ep = episodes.get(int(param)) if view == "4" and param.isdecimal() else None
            if ep and location(ep) and rate and int(rate) > 0:
                candidates[ep["id"]] = (ep, int(rate), "仓库获取途径")
            elif jump["name"]:
                alternatives.append(jump["name"] + ("（首通）" if ep and rate == "0" else ""))
        for ep, rate, source in extended[item["id"]]:
            if location(ep):
                candidates[ep["id"]] = (ep, rate, source)
        if not candidates and item["subType"] not in MATERIAL_TYPES:
            continue
        all_rows = list(candidates.values())
        selected = list(reversed(all_rows[-2:]))
        # Preserve the earlier route the owner explicitly selected in their screenshot.
        if item["id"] == 110904 and all(ep["id"] != 21210 for ep, _, _ in selected):
            selected.append(candidates[21210])
        ids = []
        for ix, (ep, rate, source) in enumerate(selected):
            stage, _, kind, _ = location(ep)
            if kind == "mainline":
                assert item["id"] in drop_index.get(stage, []), (item["name"], stage, ep["id"])
            reason = "末项" if ix == 0 else "倒数第二项" if ix == 1 else "截图指定"
            ids.append(add_target(item["id"], item["name"], ep, RATES[rate], source, reason))
        items.append(dict(id=str(item["id"]), name=item["name"], status="available" if ids else "unavailable",
                          targetIds=ids, totalSources=len(all_rows), alternatives=list(dict.fromkeys(alternatives))))
    currency = by_id(tables["currency"])
    for owner, name, ep_id in [(3, currency[3]["name"], 50106), (5, currency[5]["name"], 40106), ("will", "意志解析", 60107)]:
        route = add_target(owner, name, episodes[ep_id], "", "国服资源副本配置", "指定关卡")
        items.append(dict(id=str(owner), name=name, status="available", targetIds=[route], totalSources=1, alternatives=[]))
    return dict(revision=REVISION, scannedItems=len(tables["item"]), items=items, targets=targets)


def emit(data):
    data_js = json.dumps(data, ensure_ascii=False, indent=2)
    (DIST / "assets/materials.js").write_text(
        '"use strict";\n// Generated by tools/build-materials.py.\n(function () {\n  const catalog = ' + data_js +
        ';\n  if (typeof module === "object" && module.exports) module.exports = catalog;'
        '\n  if (globalThis.window) globalThis.window.TimekeeperMaterials = catalog;\n})();\n', encoding="utf-8")
    index = {row["id"]: row for row in data["targets"]}
    rows = []
    for item in data["items"]:
        selected = [index[t] for t in item["targetIds"]]
        def route_text(t):
            s = " · ".join(filter(None, [t["title"], t["difficulty"], t["probability"]]))
            return escape(s) + ("（截图指定）" if t["reason"] == "截图指定" else "")
        source = "、".join(dict.fromkeys(t["source"] for t in selected)) or "、".join(item["alternatives"]) or "配置未列来源"
        options = "<br>".join(route_text(t) for t in selected) or "无常驻可重复关卡"
        rows.append(f'<tr><th scope="row">{escape(item["name"])}</th><td>{options}</td><td>{escape(source)}</td></tr>')
    table = "\n".join(rows)
    total = len(data["targets"])
    html = f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>仓库材料来源核对 · 司辰事务所</title>
<style>body{{font:16px/1.65 system-ui,sans-serif;background:#13221b;color:#f1eddf;margin:0}}main{{max-width:58rem;margin:auto;padding:2rem 1rem}}a{{color:#e7ca95}}table{{width:100%;border-collapse:collapse}}th,td{{text-align:left;border-bottom:1px solid #526259;padding:.55rem .35rem}}tbody th{{font-weight:500}}p{{max-width:52rem}}td:last-child{{font-size:.92em}}</style>
<main><a href="./">返回司辰事务所</a><h1>仓库材料来源核对</h1>
<p>按国服配置逐项检查 {data["scannedItems"]} 条物品记录，列出有常驻可刷来源的物品、洞悉与共鸣等养成材料及三项目标副本，共 {total} 个可选目标。同一材料先列仓库最末的可刷关卡，其次列倒数第二个。首通奖励仅可领取一次，不参与刷取。</p>
<p>翡翠石板的配置还列有 14-21「俯冲，然后爬升」。表中同时保留截图指定的 12-21「将军与他的部下们」。资源本按指定的 06 或 07 级列出。实际开放和复现资格以游戏账号为准。</p>
<p>物品配置提供固定跳转。仓库弹窗还会追加带展示标签的主线掉落。逐项核对依据为
<a href="{BASE}/json/item.json">国服物品表</a>、<a href="{BASE}/json/episode.json">关卡表</a>、<a href="{BASE}/json/reward_group.json">奖励组</a>及<a href="{BASE}/lua/modules/logic/tips/view/MaterialTipView.lua">仓库界面规则</a>。主线编号另与 <a href="https://github.com/MAA1999/M9A">M9A v4.15.1</a> 掉落索引交叉核对。</p>
<table><thead><tr><th>材料或资源</th><th>可选关卡</th><th>获取途径</th></tr></thead><tbody>{table}</tbody></table></main></html>"""
    (DIST / "material-sources.html").write_text(html, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config_dir", type=Path)
    parser.add_argument("m9a_dir", type=Path)
    args = parser.parse_args()
    emit(build(args.config_dir, args.m9a_dir))
