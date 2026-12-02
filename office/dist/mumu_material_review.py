"""Reconcile a pre-entry balance OCR rejection using the original local Maa log."""
import json
import re
from collections import Counter
from datetime import datetime


def review_no_entry(log, prior):
    """Return independent evidence only for one complete, unambiguous worker trace."""
    try:
        start, end = (datetime.fromisoformat(prior[k]) for k in ("startedAt", "finishedAt"))
        if start.tzinfo is None or end.tzinfo is None or start >= end:
            return None
        # Maa writes wall-clock timestamps in the machine's local timezone.
        low, high = [d.astimezone().strftime("%Y-%m-%d %H:%M:%S.%f")[:23] for d in (start, end)]
        rows = prior["materialResults"]
        candidates = [r for r in rows if r["state"] == "unverified"]
        if len(candidates) != 1:
            return None
        item = candidates[0]
        stage = item["stage"]
        original = item["lastStageReading"]
        hard = re.fullmatch(r"(\d+)-(\d+)E", stage)
        if not hard or original["difficulty"] != "厄险" or type(original["costAP"]) is not int:
            return None
        chapter, episode = hard.groups()
        if not (re.fullmatch(rf"0?{int(chapter)}\s*(?:ST|ND|RD|TH)", original["chapter"])
                and int(original["episode"]) == int(episode)
                and item["title"].removeprefix(stage[:-1] + " ").strip() == original["title"]):
            return None
        target = (original["chapter"], original["episode"], original["title"], original["difficulty"])
        events = ("Tasker.Task.Starting", "Tasker.Task.Failed", "Tasker.Task.Succeeded",
                  "Node.Action.Starting", "Node.Action.Succeeded", "Node.Recognition.Failed",
                  "Node.Recognition.Succeeded", "Node.NextList.Starting")
        tasks = {}
        workers = set()
        with log.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                stamp = line[1:24]
                if not low <= stamp <= high or "!!!OnEventNotify!!!" not in line or " [details=" not in line:
                    continue
                prefix, payload = line.split(" [details=", 1)
                match = re.search(r"\[Px(\d+)\].*\[msg=([^\]]+)\]$", prefix)
                if not match or match[2] not in events:
                    continue
                event = match[2]
                data = json.loads(payload.rstrip().removesuffix("]"))
                pid, task_id = int(match[1]), data["task_id"]
                key = (pid, task_id)
                if event == "Tasker.Task.Starting" and data.get("entry") == "Combat":
                    if key in tasks:
                        return None
                    tasks[key] = dict(start=stamp, end=None, good=[], rejected=[], actions=[], lists=[], wins=0)
                node = data.get("name")
                if node == "TKCheckMaterial":
                    workers.add(pid)
                task = tasks.get(key)
                if task is None:
                    continue
                if event.startswith("Tasker.Task.") and event != "Tasker.Task.Starting":
                    task["end"] = (event, data.get("reason"), stamp)
                elif node == "TKCheckMaterial" and event.startswith("Node.Recognition."):
                    parts = data["reco_details"]["detail"]
                    if not isinstance(parts, list) or len(parts) < 6:
                        continue
                    labels = [r["detail"]["best"]["text"] if r["detail"]["best"] else "" for r in parts[:5]]
                    if labels[0] != "开始行动":
                        continue
                    identity = tuple(labels[1:])
                    if event.endswith("Succeeded") and len(parts) == 7:
                        cost = parts[6]["detail"]["best"]["text"].strip()
                        if re.fullmatch(r"[-−－]\s*\d{1,2}", cost):
                            task["good"].append((identity, int(cost[1:])))
                    if event.endswith("Failed") and len(parts) == 6:
                        raw = parts[5]["detail"]["all"]
                        if len(raw) == 1 and raw[0].get("score", 0) >= 0.8:
                            value = raw[0]["text"]
                            if value != value.strip() and re.fullmatch(r"[0-9０-９]{1,4}", value.strip()):
                                task["rejected"].append((identity, int(value), stamp))
                elif event.startswith("Node.Action."):
                    action = data.get("action_details", {}).get("action")
                    task["actions"].append((node, event, action, stamp))
                    if node == "TargetCountProgress" and event == "Node.Action.Succeeded":
                        task["wins"] += 1
                elif event == "Node.NextList.Starting" and node == "ReadyForAction":
                    task["lists"].append([n["name"] for n in data.get("list", [])])
        choices = [(k, t) for k, t in tasks.items() if t["good"] or t["rejected"]]
        if len(workers) != 1 or not choices:
            return None
        key, last = max(choices, key=lambda v: v[1]["start"])
        # The original material dispatch must be the final Combat in this worker,
        # and its last action a read-only dispatch with exactly one guarded successor.
        if any(k[0] == key[0] and t["start"] > last["start"] for k,t in tasks.items()):
            return None
        if not last["end"] or last["end"][:2] != ("Tasker.Task.Failed", "recognition_timeout"):
            return None
        if (not last["actions"] or last["actions"][-1][:3] != ("ReadyForAction", "Node.Action.Succeeded", "DoNothing")
                or not last["lists"] or any(x != ["TKCheckMaterial"] for x in last["lists"]) or last["good"]
                or any(n in ("TKCheckMaterial", "TKEnterMaterial", "TargetCountStartReplay", "TargetCountProgress")
                       for n, *_ in last["actions"])):
            return None
        rejected = last["rejected"]
        if len({r[2] for r in rejected}) < 2 or len({(r[0],r[1]) for r in rejected}) != 1:
            return None
        identity, available, stamp = rejected[-1]
        if identity != target or available >= original["costAP"]:
            return None
        wins = Counter()
        prices = []
        for k,t in choices:
            if not t["wins"]:
                continue
            known = set(t["good"])
            if k[0] != key[0] or len(known) != 1 or t["wins"] != 1 or not t["end"] or t["end"][0] != "Tasker.Task.Succeeded":
                return None
            labels, price = known.pop()
            wins[labels] += 1
            if labels == target:
                prices.append(price)
        if (not prices or any(p != original["costAP"] for p in prices)
                or wins[target] != item["completed"] or sum(wins.values()) != prior["completed"]):
            return None
        return dict(stage=stage, availableAP=available, costAP=original["costAP"], noEntry=True,
                    completed=item["completed"], taskId=key[1], observedAt=datetime.fromisoformat(stamp).astimezone().isoformat())
    except (OSError, AttributeError, IndexError, KeyError, TypeError, ValueError):
        return None
