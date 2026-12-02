import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_material_review import review_no_entry


class ReviewTest(unittest.TestCase):
    def trace(self, path, *, price=25, entered=False, balance="　10", pid=32):
        lines = []
        def emit(time, task, event, **data):
            body = json.dumps({"task_id": task, **data}, ensure_ascii=False)
            lines.append(f"[2026-11-27 10:{time}][INF][Px{pid}][Tx50] !!!OnEventNotify!!! [msg={event}] [details={body}]")
        def fields(*texts):
            return [{"detail":{"best":{"text":text}, "all":[{"text":text,"score":0.92}]}} for text in texts]
        labels = ("开始行动", "14TH", "20", "叛逆的剑", "厄险")
        emit("00:00.000", 100, "Tasker.Task.Starting", entry="Combat")
        emit("00:01.000", 100, "Node.Recognition.Succeeded", name="TKCheckMaterial",
             reco_details={"detail":fields(*labels, "34", f"-{price}")})
        emit("01:01.000", 100, "Node.Action.Succeeded", name="TargetCountProgress", action_details={"action":"Custom"})
        emit("01:30.000", 100, "Tasker.Task.Succeeded", entry="Combat", reason="completed")
        emit("03:00.000", 200, "Tasker.Task.Starting", entry="Combat")
        if entered:
            emit("03:01.000", 200, "Node.Action.Starting", name="TKEnterMaterial")
        emit("03:11.000", 200, "Node.Action.Succeeded", name="ReadyForAction", action_details={"action":"DoNothing"})
        for stamp in ("03:11.001", "03:12.000"):
            emit(stamp, 200, "Node.NextList.Starting", name="ReadyForAction", list=[{"name":"TKCheckMaterial"}])
            rejected = fields(*labels, balance)
            rejected[-1]["detail"]["best"] = None
            emit(stamp, 200, "Node.Recognition.Failed", name="TKCheckMaterial", reco_details={"detail":rejected})
        emit("03:13.000", 200, "Tasker.Task.Failed", entry="Combat", reason="recognition_timeout")
        path.write_text("\n".join(lines), encoding="utf-8")

    def test_original_dispatch_balance_and_prior_wins_are_required(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "maafw.log"
            for case in ("complete", "entry", "price", "budget", "different-day", "win-count", "stage", "missing-history"):
                with self.subTest(case=case):
                    self.trace(log, entered=case == "entry", price=24 if case == "price" else 25,
                               balance="　34" if case == "budget" else "　10")
                    row = {"state":"unverified", "stage":"14-20E", "title":"14-20 叛逆的剑", "completed":1,
                           "lastStageReading":{"chapter":"14TH", "episode":"20", "title":"叛逆的剑", "difficulty":"厄险", "costAP":25}}
                    prior = {"startedAt":datetime(2026,11,27,9,59).astimezone().isoformat(),
                             "finishedAt":datetime(2026,11,27,10,5).astimezone().isoformat(),
                             "materialResults":[row], "completed":1}
                    if case == "different-day":
                        prior["startedAt"] = datetime(2026,11,28,9).astimezone().isoformat()
                    if case == "win-count":
                        prior["completed"] = 2
                    if case == "stage":
                        row["stage"] = "13-20E"
                    if case == "missing-history":
                        prior.pop("startedAt")
                    got = review_no_entry(log, prior)
                    if case == "complete":
                        self.assertEqual((got["stage"], got["availableAP"], got["costAP"], got["noEntry"],got["taskId"]),
                                         ("14-20E", 10, 25, True, 200))
                    else:
                        self.assertIsNone(got)
