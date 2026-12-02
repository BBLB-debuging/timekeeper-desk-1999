import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_daily import Commission


class WildernessTest(unittest.TestCase):
    def test_missing_hall_retries_navigation_once_before_collecting(self):
        job = Commission(None, Mock(), threading.Event(), Mock(), None, None, "game")
        job.home = Mock(return_value=(True, False))
        job.resource.get_node_data.return_value = {"recognition": {}, "action": {}}
        entries = []
        def task(name, nodes, observe):
            entries.append(name)
            if name == "TKLocateHall":
                locator = nodes["EnterAncientHall"]["action"]["param"]
                self.assertEqual(locator["target"], [1199, 146, 2, 2])
                self.assertEqual(locator["target_offset"], [0, 0, 0, 0])
                self.assertIn("TKOpenMapHall", nodes["TKLocateHall"]["next"])
                labels = nodes["TKOpenMapHall"]["recognition"]["param"]["all_of"]
                self.assertEqual(len(labels), 2)
                return (True, {"TKAtHall"}) if entries.count(name) == 2 else (False, set())
            hits = {"TKEnterWilderness": "TKInWilderness", "TKCheckBuilding": "TKBuildingEmpty", "TKFactory": "TKNoProduct"}
            return True, {hits[name]}
        job.task = task
        job.wilderness()
        self.assertEqual(entries, ["TKEnterWilderness","TKLocateHall","TKEnterWilderness","TKLocateHall",
                                   "TKCheckBuilding","TKLocateHall","TKFactory"])
        job.home.assert_called_once()
        last = job.emit.call_args.kwargs
        self.assertIn("微尘钟楼暂无可收产出", last["message"])
        self.assertIn("利齿市集未核实（未进入古厅，未发起收取）", last["message"])
        self.assertEqual(last["phaseState"], "unverified")
