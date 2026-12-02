import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_lucid import BattleLost, LucidUI, Unverified, run_lucid


class LucidTest(unittest.TestCase):
    def setUp(self):
        self.c = Mock()
        self.c.stop.wait.return_value = False
        self.ui = LucidUI(self.c)
        self.ui.source = lambda name: {"upstream": name}
        self.c.resource.get_node_data.return_value = {"action": "Click"}
        self.ui.do = Mock(return_value=True)

    def test_score_must_settle_after_overview_animation(self):
        self.ui.match = Mock(return_value="Score")
        self.ui.result = Mock(side_effect=[
            SimpleNamespace(best_result=SimpleNamespace(text=f"{n}/200")) for n in (0, 80, 200, 200)
        ])
        self.assertEqual(self.ui.score(1)[0], 200)

    def test_reward_requires_game_confirmation(self):
        self.ui.hidden_total_reward = Mock(return_value=False)
        self.ui.match = Mock(side_effect=["Panel", "Claim", None])
        with self.assertRaisesRegex(Unverified, "发奖待核对"):
            self.ui.panel(total=True)
        self.c.phase.assert_not_called()

    def test_hidden_reward_requires_full_overview_and_two_settled_frames(self):
        import numpy as np
        blank = np.zeros((720, 1280, 3), dtype=np.uint8)
        blank[640:665, 282:423] = 140
        with_gift = blank.copy()
        with_gift[642:661, 480:496] = 180
        shot = self.c.tasker.controller.post_screencap.return_value.wait.return_value
        shot.succeeded = True
        self.ui.match = Mock(return_value="Overview")
        for frames, expected in [([blank, blank], True), ([blank, with_gift], False),
                                 ([np.zeros_like(blank)], False)]:
            with self.subTest(expected=expected):
                shot.get.side_effect = iter(frames)
                self.assertEqual(self.ui.hidden_total_reward(), expected)
        self.ui.match.return_value = None
        self.assertFalse(self.ui.hidden_total_reward())

    def test_no_reward_entry_has_separate_receipt(self):
        self.ui.panel = Mock(return_value=None)
        self.ui.total_rewards()
        self.assertIn("无需领取", self.c.phase.call_args.args[2])

    def test_claims_count_popups_and_recheck_panel(self):
        self.ui.match = Mock(side_effect=["Panel", "Claim", "Payout", "Claim", "Payout", "Empty"])
        self.assertEqual(self.ui.panel(), 2)
        self.assertEqual(self.c.phase.call_count, 2)

    def test_map_finish_skips_both_fights_but_checks_rewards(self):
        self.ui.match = Mock(side_effect=["Detail", "Finished"])
        self.ui.score = Mock(return_value=(200, {}))
        self.ui.fight_half = Mock()
        self.ui.panel = Mock(return_value=0)
        self.ui.enter = Mock()
        self.ui.fragment(1)
        self.ui.fight_half.assert_not_called()
        self.ui.panel.assert_called_once()

    def test_stale_map_never_starts_the_same_half_again(self):
        self.ui.match = Mock(side_effect=["Detail", None, "First", None, "First"])
        self.ui.score = Mock(return_value=(0, {}))
        self.ui.fight_half = Mock()
        with self.assertRaisesRegex(Unverified, "地图尚未更新"):
            self.ui.fragment(3)
        self.ui.fight_half.assert_called_once_with(3, 1)

    def test_post_victory_accepts_only_known_navigation(self):
        self.ui.match = Mock(side_effect=["Victory", "Skip", "Blank", "Map"])
        self.ui.close_victory()
        self.assertEqual([c.args[0]["upstream"] for c in self.ui.do.call_args_list],
                         ["LucidscapeVictory", "LucidscapeSkip", "LucidscapeClickBlank"])

    def test_loss_checks_available_rewards_without_restarting_lost_battle(self):
        self.ui.enter = Mock()
        self.ui.fragment = Mock(side_effect=[None, BattleLost("片段 2 战败")])
        self.ui.total_rewards = Mock()
        with patch("mumu_lucid.LucidUI", return_value=self.ui), patch("mumu_lucid.authenticate"), \
                patch("mumu_lucid.foreground", return_value="com.shenlan.m.reverse1999/.UnityPlayerActivity"), \
                patch("mumu_lucid.game_foreground", return_value=True), patch("mumu_lucid.official_sdk", return_value=False):
            run_lucid(self.c, {})
        self.assertEqual([c.args[0] for c in self.ui.fragment.call_args_list], [1, 2])
        self.ui.total_rewards.assert_called_once()
        self.assertEqual(self.c.emit.call_args.kwargs["state"], "incomplete")

