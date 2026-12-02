import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_daily import Commission


class JukeboxTest(unittest.TestCase):
    def setUp(self):
        self.run = Commission(None, Mock(), threading.Event(), Mock(), None, None, None)
        self.run.resource.get_node_data.return_value = {"recognition": {"type": "DirectHit"}}

    def test_home_without_an_entry_receipt_leaves_both_tabs_unverified(self):
        self.run.task = Mock(return_value=(True, {"HomeFlag"}))
        self.run.jukebox()
        statuses = [(event.kwargs["phase"], event.kwargs["phaseState"])
                    for event in self.run.emit.call_args_list]
        self.assertIn(("jukebox", "unverified"), statuses)
        self.assertIn(("focus", "unverified"), statuses)

    def test_entry_without_a_badge_still_checks_both_tabs(self):
        self.run.task = Mock(return_value=(True, {"TKInsideJukebox"}))
        self.run.collect_tab = Mock()
        self.run.jukebox()
        entry, nodes, _ = self.run.task.call_args.args
        self.assertIn("TKJukeboxHomeIcon", nodes[entry]["next"])
        self.assertEqual([c.args[:2] for c in self.run.collect_tab.call_args_list],
                         [("jukebox", "读碟时间"), ("focus", "专注嘉奖")])

    def test_late_revelry_payout_and_300_point_increase(self):
        self.run.tasker = Mock()
        readings = iter(["53", "100/1000", "53", "400/1000"])
        self.run.tasker.get_latest_node.side_effect = lambda key: Mock(
            recognition=Mock(best_result=Mock(text=next(readings))))
        scores = {"TKRevelryLevel", "TKRevelryPoints"}
        self.run.task = Mock(side_effect=[(True, {"TKRevelryClaim"}), (True, scores),
            (True, {"TKRevelryTake", "TKRevelryReturned"}), (True, scores | {"TKLateRevelryPayout"}),
            (True, {"TKRevelryPending"})])
        self.run.collect_revelry()
        receipt = self.run.emit.call_args.kwargs
        self.assertEqual(receipt["phaseState"], "done")
        self.assertIn("300", receipt["message"])
        self.assertEqual([c.args[0] for c in self.run.task.call_args_list].count("TKRevelrySubmit"), 1)

    def test_missing_focus_button_without_current_checked_cell_is_unverified(self):
        self.run.task = Mock(return_value=(True, {"TKFreeTrackOnly"}))
        self.run.focus_collected = Mock(return_value=None)
        self.run.collect_tab("focus", "专注嘉奖", [818,42,212,80], [838,63,10,10])
        self.assertEqual(self.run.emit.call_args.kwargs["phaseState"], "unverified")


if __name__ == "__main__":
    unittest.main()
