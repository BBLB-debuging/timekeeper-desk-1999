import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_silence import run_silence


class SilenceTest(unittest.TestCase):
    def run_case(self, hits, home=True):
        c = Mock()
        c.resource.get_node_data.return_value = {"recognition": {"type": "OCR"}}
        c.task.side_effect = [(True, set(row)) for row in hits]
        c.battle_playback.side_effect = nullcontext
        c.home.return_value = home, False
        return run_silence(c), c

    def test_existing_expedition_preserved(self):
        result, c = self.run_case([["SOSStop"]])
        self.assertFalse(result)
        self.assertEqual(c.task.call_args.args[1]["SOSStop"]["action"], "StopTask")
        c.battle_playback.assert_not_called()

    def test_backend_finishing_does_not_count_as_a_settlement(self):
        result, c = self.run_case([["SOSMainMenu"], ["SOSMain"], [], []])
        self.assertFalse(result)
        self.assertEqual(c.phase.call_args.args[1], "unverified")

    def test_confirmed_result_is_preserved_when_return_is_uncertain(self):
        result, c = self.run_case([["SOSMainMenu"], ["SOSMain"], [], ["TKSilenceScore"], []], False)
        self.assertFalse(result)
        self.assertEqual([call.args[:2] for call in c.phase.call_args_list[-2:]],
                         [("silence", "done"), ("silenceReturn", "unverified")])

    def test_one_settlement_disables_restart_and_uses_battle_speed(self):
        result, c = self.run_case([["SOSMainMenu"], ["SOSMain"], [], ["TKSilenceSummary"], []])
        self.assertTrue(result)
        c.battle_playback.assert_called_once()
        play = c.task.call_args_list[2].args[1]
        for key in ("SOSMainMenu", "SOSStop", "SOSSelectNoise", "SOSInformation", "SOSSummary"):
            self.assertEqual(play[key]["action"], "StopTask")
