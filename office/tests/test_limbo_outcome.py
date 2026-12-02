import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_limbo import LimboUI


class LimboOutcomeTest(unittest.TestCase):
    def observe(self, frames, seconds=30):
        now = 0
        round_text = ""
        screen = iter(frames)
        commission = Mock()
        commission.battle_playback.side_effect = nullcontext
        commission.stop.wait.return_value = False
        ui = LimboUI(commission)
        ui.source = Mock(return_value={})
        ui.do = Mock()
        ui.result = lambda key: SimpleNamespace(filtered_results=[SimpleNamespace(text=round_text)])
        def match(probes, timeout):
            nonlocal now, round_text
            if "BattleHUD" in probes:
                return "BattleHUD"
            self.assertNotIn("IdleAuto", probes)
            self.assertNotIn("Rules", probes)
            now += seconds
            frame = next(screen)
            if frame in ("Victory", "Defeat"):
                return frame
            round_text = frame
            return "Round"
        ui.match = match
        started = Mock()
        with patch("mumu_limbo.time.monotonic", side_effect=lambda: now):
            outcome = ui.await_battle(started, observe_only=True)
        ui.do.assert_not_called()
        return outcome, started.call_count

    def test_advancing_rounds_allow_long_fights_but_report_battle_start_once(self):
        rounds = ["回合：1/20"] * 5 + ["回合：2/20"] * 5
        self.assertEqual(self.observe(rounds + ["Victory"]), ("victory", 1))

    def test_unchanged_round_or_inconsistent_total_cannot_extend_stalled_fight(self):
        self.assertEqual(self.observe(["回合：1/20"] * 5 + ["回合：8/80"] * 6), ("pending", 1))

    def test_absolute_limit_applies_even_to_advancing_rounds(self):
        frames = [f"回合：{i}/20" for i in range(1, 21)] + ["Victory"]
        self.assertEqual(self.observe(frames, seconds=65), ("pending", 1))

    def test_loading_alone_does_not_report_entry_or_victory(self):
        self.assertEqual(self.observe([""] * 9), ("pending", 0))
        self.assertEqual(self.observe(["Defeat"]), ("defeat", 0))
