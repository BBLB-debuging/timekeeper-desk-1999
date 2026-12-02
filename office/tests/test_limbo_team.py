import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_limbo import LimboUI


class TeamSelectionTest(unittest.TestCase):
    def setUp(self):
        commission = MagicMock()
        self.frame = np.zeros((720,1280,3), dtype=np.uint8)
        self.roster_rows = [[(370+dx, y+59) for dx in (19, 166, 314, 461)] for y in (110, 268)]
        self.formation = [(565, 87), (731, 147), (897, 119), (1063, 87)]
        for x, y in self.roster_rows[0] + self.roster_rows[1] + self.formation:
            self.frame[y:y+22,x:x+22] = [91,65,42]
            self.frame[y+9:y+13,x+5:x+18] = 255
        job = commission.tasker.controller.post_screencap.return_value.wait.return_value
        job.succeeded = True
        job.get.return_value = self.frame
        self.ui = LimboUI(commission)
        self.ui.source = MagicMock(side_effect=lambda name: {"source": name})
        self.ui.do = MagicMock(return_value=True)
        self.ui.result = MagicMock(return_value=SimpleNamespace(best_result=SimpleNamespace(text="自定义队名")))
        self.ui.row = MagicMock(side_effect=lambda n, _: [370, 110 + n * 158, 31, 24])

    def screens(self, states):
        self.ui.match = MagicMock(side_effect=lambda choices, *args:
                                 next(states) if "ActiveTeam" in choices else next(iter(choices)))

    def test_second_team_must_change_to_active_after_reopening(self):
        self.screens(iter(["AvailableTeam", "ActiveTeam"]))
        self.assertTrue(self.ui.team(2))
        self.assertEqual([a.args[0] for a in self.ui.row.call_args_list], [0, 0, 1, 0, 0, 1])
        checks = [a.args[0] for a in self.ui.match.call_args_list if "ActiveTeam" in a.args[0]]
        for pair in checks:
            active = pair["ActiveTeam"]["param"]["all_of"][0]["recognition"]["param"]
            self.assertEqual(active["roi"], [1078, 341, 139, 56])
            self.assertEqual(active["expected"], "^使用中$")
        formation = next(a.args[0]["Formation"] for a in self.ui.match.call_args_list if "Formation" in a.args[0])
        label = formation["param"]["all_of"][-1]["recognition"]["param"]
        self.assertEqual(label["expected"], "^自定义队名$")
        self.assertEqual(label["roi"], [736, 630, 209, 37])
        self.assertFalse(label["only_rec"])
        self.assertEqual(self.ui.last_check, "")

    def test_active_first_team_does_not_click_use(self):
        self.screens(iter(["ActiveTeam"]))
        self.assertTrue(self.ui.team(1))
        self.assertEqual([a.args[0] for a in self.ui.row.call_args_list], [0, 0, 0])
        for call in self.ui.do.call_args_list:
            self.assertNotIn("^使用$", str(call))

    def test_wrong_formation_name_stops_after_selected_row_was_active(self):
        self.ui.match = MagicMock(side_effect=lambda choices, *args:
                                 None if "Formation" in choices else next(iter(choices)))
        self.assertFalse(self.ui.team(1))
        self.assertEqual(self.ui.last_check, "在出战页核对第一编队「自定义队名」")

    def test_missing_or_replaced_member_blocks_start_but_matching_partial_team_is_valid(self):
        x, y = self.formation[3]
        self.frame[y:y+22,x:x+22] = 0
        self.screens(iter(["ActiveTeam"]))
        self.assertFalse(self.ui.team(2))
        self.assertIn("苏醒或缺位", self.ui.last_check)
        x, y = self.roster_rows[1][3]
        self.frame[y:y+22,x:x+22] = 0
        self.screens(iter(["ActiveTeam"]))
        self.assertTrue(self.ui.team(2))
        x, y = self.formation[1]
        self.frame[y+1:y+7,x+2:x+10] = (55,55,152)
        self.screens(iter(["ActiveTeam"]))
        self.assertFalse(self.ui.team(2))

    def test_missing_row_unconfirmed_switch_or_empty_top_name_stops(self):
        self.screens(iter(["AvailableTeam", "AvailableTeam"]))
        self.assertFalse(self.ui.team(2))
        self.assertIn("第二编队", self.ui.last_check)
        self.ui.row.return_value = None
        self.ui.row.side_effect = None
        self.assertFalse(self.ui.team(1))
        self.ui.row.return_value = [370, 110, 31, 24]
        self.ui.result.return_value = SimpleNamespace(best_result=None)
        self.assertFalse(self.ui.team(1))

    def test_no_action_for_unknown_team_number(self):
        for number in (0, 3, True, "2"):
            self.assertFalse(self.ui.team(number))
        self.ui.source.assert_not_called()
        self.ui.do.assert_not_called()


if __name__ == "__main__":
    unittest.main()
