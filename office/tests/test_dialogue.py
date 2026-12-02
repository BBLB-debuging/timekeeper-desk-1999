from pathlib import Path
import re
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"dist"))
from mumu_dialogue import choose_reply, Dialogue, SKIP_QUESTION


def line(text, y=220, x=640):
    return SimpleNamespace(text=text, box=(x,y,150,25), score=.98)


class StoryDialogueTests(unittest.TestCase):
    def test_skip_question_requires_story_context(self):
        pattern = SKIP_QUESTION["param"]["expected"]
        for label in ("确定跳过该剧情？", "完整观看剧情将会对后续玩法有所帮助，是否跳过剧情？"):
            self.assertRegex(label, pattern)
        for label in ("是否购买？", "是否跳过本场战斗？", "确认"):
            self.assertIsNone(re.search(pattern, label))

    def test_still_visible_locked_skip_allows_dialogue_to_progress(self):
        ui = Mock()
        ui.match.return_value = None
        dialogue = Dialogue(ui)
        self.assertTrue(dialogue.act("DialogueSkip"))
        self.assertNotIn("DialogueSkip", dialogue.probes())
        self.assertIn("DialogueLine", dialogue.probes())
        self.assertTrue(dialogue.act("DialogueConfirm"))
        self.assertIn("DialogueSkip", dialogue.probes())
        self.assertEqual(ui.do.call_count,2)

    def test_choice_column_rejects_wrapped_or_scattered_text(self):
        first, second = line("你刚才看见了吗？"), line("也许下次再说。", y=328)
        self.assertEqual(choose_reply([second, first])[0], first.text)
        for rows in ([first], [first, line("在这里。", y=250)], [first, line("在这里。", y=320, x=820)]):
            self.assertIsNone(choose_reply(rows))

    def test_payment_battle_and_unknown_screens_get_no_taps(self):
        ui = Mock()
        ui.match.return_value = "DialogueBlocked"
        dialogue = Dialogue(ui)
        for state in (*dialogue.probes(), None, "Map", "Team"):
            self.assertFalse(dialogue.act(state))
        ui.do.assert_not_called()

    def test_repeated_dialogue_gives_way_to_manual_inspection(self):
        ui=Mock()
        ui.match.side_effect=lambda probes, timeout: "SpeechText" if "SpeechText" in probes else None
        ui.result.return_value.filtered_results=[line("我有一件事想问你。")]
        ui.do.return_value=True
        dialogue=Dialogue(ui)
        for _ in range(4):
            self.assertTrue(dialogue.act("DialogueLine"))
        self.assertFalse(dialogue.act("DialogueLine"))
        self.assertEqual(ui.do.call_count,4)
        self.assertEqual(ui.do.call_args.args[0]["type"],"And")
