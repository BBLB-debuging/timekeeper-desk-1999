import sys
import unittest
from pathlib import Path
from unittest.mock import ANY, Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_limbo import LimboUI, ex_pattern, run_limbo, segment_pattern


class LimboTests(unittest.TestCase):
    def setUp(self):
        self.commission = Mock()
        self.ui = Mock()
        self.ui.match.return_value = None
        self.ui.fight.return_value = "victory"
        self.ui.reset_target.return_value = "ready"
        self.ui.dismiss_outcome.return_value = True
        wrapper = patch("mumu_limbo.LimboUI", return_value=self.ui)
        wrapper.start()
        self.addCleanup(wrapper.stop)

    def execute(self, **settings):
        return run_limbo(self.commission, {"enabled": True, **settings})

    def receipt(self):
        return self.commission.record_limbo.call_args.args

    def test_labels_are_exact(self):
        self.assertRegex("EX-7", ex_pattern(7))
        self.assertNotRegex("EX-17", ex_pattern(1))
        for floor, roman in enumerate("ⅠⅡⅢⅣⅤⅥⅦ", 1):
            for half in (1, 2):
                self.assertRegex(f"深眠片段·{roman}-0{half}", segment_pattern(floor, half))
                self.assertNotRegex(f"深眠片段·{roman}-0{3-half}", segment_pattern(floor, half))
        self.assertNotRegex("深眠片段·II-01", segment_pattern(1, 1))

    def test_stars_never_select_team(self):
        for stars in range(6):
            with self.subTest(stars=stars):
                self.ui.reset_mock()
                self.ui.inspect_floor.side_effect = [(1, 6), (2, stars), (2, 6), (3, 6), (4, 6), (5, 0)]
                self.ui.panel_half.side_effect = [2, 1]
                self.assertTrue(self.execute())
                self.ui.fight.assert_called_once_with(2, 2, ANY, ANY)
                self.assertEqual(self.receipt()[0], [{"floor": 2, "half": 2, "team": 2}])
                self.assertEqual(self.receipt()[1]["reason"], "manual")
                self.assertEqual(self.receipt()[1]["floor"], 5)
                self.assertEqual(self.ui.inspect_floor.call_args_list,
                                 [call(n) for n in (1, 2, 2, 3, 4, 5)])
                self.ui.reset_target.assert_not_called()

    def test_skip_complete_then_next_unlocked(self):
        self.ui.inspect_floor.side_effect = [(1, 3), (2, 0), (2, 1), (2, 2), (3, 6), (4, 6), (5, 0)]
        self.ui.panel_half.side_effect = ["complete", 1, 2, "complete", 1]
        self.assertTrue(self.execute())
        self.assertEqual(self.ui.fight.call_args_list, [call(2, 1, ANY, ANY), call(2, 2, ANY, ANY)])
        self.assertEqual(self.ui.inspect_floor.call_count, 7)

    def test_finish_icon_retains_partial_clear(self):
        self.ui.inspect_floor.side_effect = [(n, 1) for n in range(1, 8)]
        self.ui.match.return_value = "Finished"
        self.assertTrue(self.execute())
        self.assertEqual(self.receipt()[1], {"reason":"complete", "floor":7, "stars":1})
        self.ui.panel_half.assert_not_called()
        self.ui.fight.assert_not_called()

    def test_safe_stop_on_unverified_partial(self):
        self.ui.inspect_floor.return_value = (1, 3)
        self.ui.panel_half.return_value = "unknown"
        self.assertFalse(self.execute())
        self.ui.fight.assert_not_called()
        self.assertEqual(self.receipt()[1]["reason"], "unknown")

    def test_battle_pending_preserves_game(self):
        self.ui.inspect_floor.return_value = (1, 0)
        self.ui.panel_half.return_value = 1
        self.ui.fight.return_value = "pending"
        self.assertFalse(self.execute())
        self.ui.fight.assert_called_once_with(1, 1, ANY, ANY)
        self.assertEqual(self.receipt()[0], [])
        self.assertEqual(self.receipt()[1]["reason"], "pending")

    def test_victory_preserved_if_map_does_not_return(self):
        self.ui.inspect_floor.return_value = (1, 0)
        self.ui.panel_half.return_value = 1
        self.ui.dismiss_outcome.return_value = False
        self.assertFalse(self.execute())
        self.assertEqual(self.receipt()[0], [{"floor": 1, "half": 1, "team": 1}])
        self.ui.fight.assert_called_once_with(1, 1, ANY, ANY)

    def test_no_duplicate_after_stale_map(self):
        self.ui.inspect_floor.return_value = (1, 0)
        self.ui.panel_half.return_value = 1
        self.assertFalse(self.execute())
        self.ui.fight.assert_called_once_with(1, 1, ANY, ANY)
        self.assertEqual(len(self.receipt()[0]), 1)

    def test_rightmost_or_stale_map_never_certifies_uninspected_planets(self):
        for screens in ([(6, 2)], [(7, 6)], [(1, 6), (1, 6)], [(1, 6), ("locked", None)],
                        [(1, 6), ("unknown", None)], [("complete", None)]):
            with self.subTest(screens=screens):
                self.ui.inspect_floor.side_effect = screens
                self.assertFalse(self.execute())
                self.assertEqual(self.receipt()[1]["reason"], "unknown")
                self.ui.fight.assert_not_called()

    def test_confirmed_locked_mode_skips_only_before_first_planet(self):
        self.ui.inspect_floor.return_value = ("locked", None)
        self.assertTrue(self.execute())
        self.assertEqual(self.receipt()[1]["reason"], "locked")
        self.ui.fight.assert_not_called()

    def test_handoff_at_first_remaining_half_even_after_low_star_completed_manual_planet(self):
        self.ui.inspect_floor.side_effect = [(1, 6),(2, 6),(3, 6),(4, 6),(5, 2),(6, 3)]
        self.ui.panel_half.side_effect = ["complete", 2]
        self.assertTrue(self.execute())
        self.assertEqual(self.receipt(), ([], {"reason":"manual","floor":6,"half":2,"stars":3}))
        self.ui.fight.assert_not_called()
        self.ui.reset_target.assert_not_called()

    def test_targeted_reset_only_once_and_stops_after_lower(self):
        self.ui.inspect_floor.side_effect = [(6, 6), (6, 3), (6, 5)]
        self.ui.panel_half.side_effect = ["complete", 2, "complete"]
        self.assertTrue(self.execute(testFloor=6, manualFrom=7))
        self.assertEqual(self.ui.inspect_floor.call_args_list, [call(6), call(6), call(6, relocate=False)])
        self.ui.reset_target.assert_called_once()
        self.assertEqual(self.ui.fight.call_args_list, [call(6, 1, ANY, ANY), call(6, 2, ANY, ANY)])
        self.assertEqual(self.receipt()[1]["reason"], "complete")
        self.assertEqual(self.receipt()[1]["stars"], 5)

    def test_target_mismatch_or_unverified_reset_never_enters(self):
        self.ui.inspect_floor.return_value = 2, 6
        self.assertFalse(self.execute(testFloor=1))
        self.ui.reset_target.assert_not_called()
        self.ui.inspect_floor.return_value = 1, 6
        self.ui.panel_half.return_value = "complete"
        self.ui.reset_target.return_value = "pending"
        self.assertFalse(self.execute(testFloor=1))
        self.ui.reset_target.assert_called_once()
        self.assertEqual(self.receipt()[1]["reason"], "reset_pending")
        self.ui.fight.assert_not_called()

    def test_invalid_or_manual_target_never_triggers_navigation(self):
        for target in (0, True, "1", 5, 8):
            self.assertTrue(self.execute(testFloor=target))
            self.ui.inspect_floor.assert_not_called()

    def test_same_completed_map_after_target_reset_is_not_success(self):
        self.ui.inspect_floor.return_value = 1, 6
        self.ui.panel_half.return_value = "complete"
        self.assertFalse(self.execute(testFloor=1))
        self.ui.reset_target.assert_called_once()
        self.ui.fight.assert_called_once_with(1, 1, ANY, ANY)

    def test_resume_retains_upper_and_only_plays_lower(self):
        resume = {"floor": 1, "receipts": [{"floor": 1, "half": 1, "team": 1}],
                  "hadPossibleEntry": False, "resetConfirmed": True, "resetAttempted": True}
        self.ui.inspect_floor.side_effect = [(1, 3), (1, 6)]
        self.ui.panel_half.side_effect = [2, "complete"]
        self.assertTrue(run_limbo(self.commission, {"testFloor": 1}, resume=resume))
        self.ui.reset_target.assert_not_called()
        self.ui.fight.assert_called_once_with(1, 2, ANY, ANY)
        self.assertEqual(len(self.receipt()[0]), 2)

    def test_resume_never_confirms_unsettled_reset_again(self):
        resume = {"floor": 1, "receipts": [], "hadPossibleEntry": False,
                  "resetConfirmed": False, "resetAttempted": True}
        self.ui.inspect_floor.return_value = (1, 6)
        self.ui.panel_half.return_value = "complete"
        self.assertFalse(run_limbo(self.commission, {"testFloor": 1}, resume=resume))
        self.ui.reset_target.assert_not_called()
        self.ui.fight.assert_not_called()

    def test_final_click_failure_may_have_started_battle(self):
        ui = LimboUI(self.commission)
        ui.source = Mock(return_value={})
        ui.verified_floor = 2
        ui.result = Mock(return_value=Mock(box=(880, 320, 64, 84)))
        ui.match = Mock(return_value="Formation")
        ui.team = Mock(return_value=True)
        ui.do = Mock(side_effect=[True, False])
        self.assertEqual(ui.fight(2, 1), "pending")
        ui.team.assert_called_once_with(1)

    def test_dialog_scope_mismatch_never_confirms(self):
        ui = LimboUI(self.commission)
        ui.do = Mock(return_value=True)
        ui.match = Mock(side_effect=["Upper", None])
        report = Mock()
        self.assertEqual(ui.reset_target(2, report), "scope")
        report.assert_not_called()
        self.assertEqual(ui.do.call_count, 2)

    def test_scoped_live_dialog_text_and_other_stage(self):
        ui = LimboUI(self.commission)
        recognition = ui.reset_confirmation(2)
        text = recognition["param"]["all_of"][1]["recognition"]["param"]["expected"]
        self.assertRegex("重置后，此梦境将恢复到片段深眠片段·II-01挑战前，是否确认？", text)
        self.assertNotRegex("重置后，此梦境将恢复到片段深眠片段·III-01挑战前，是否确认？", text)
        self.assertNotRegex("重置后，此梦境将恢复到片段深眠片段·II-02挑战前，是否确认？", text)

    def test_resume_observes_submitted_lower_without_reentering(self):
        original = {"floor": 1, "half": 1, "team": 1}
        resume = {"floor": 1, "entryHalf": 2, "receipts": [original], "hadPossibleEntry": True,
                  "resetConfirmed": True, "resetAttempted": True}
        self.ui.resume_scene.return_value = "battle"
        self.ui.await_battle.return_value = "victory"
        self.ui.inspect_floor.return_value = (1, 6)
        self.ui.panel_half.return_value = "complete"
        self.assertTrue(run_limbo(self.commission, {"testFloor": 1}, resume=resume))
        self.assertEqual(self.receipt()[0], [original, {"floor": 1, "half": 2, "team": 2}])
        self.ui.fight.assert_not_called()
        self.ui.inspect_floor.assert_called_once_with(1, relocate=False)
        del resume["entryHalf"]
        self.assertFalse(run_limbo(self.commission, {"testFloor": 1}, resume=resume))
        self.assertEqual(self.receipt()[0], [original])


if __name__ == "__main__":
    unittest.main()
