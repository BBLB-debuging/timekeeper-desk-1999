import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_daily import Commission


class MailboxTest(unittest.TestCase):
    def run_mail(self, unread, award=False, claim=True, can_open=True):
        tasker, resource, emit = Mock(), Mock(), Mock()
        resource.get_node_data.return_value = {"recognition":{"type":"TemplateMatch"}}
        job = Commission(tasker, resource, threading.Event(), emit, None, None, None)
        unread = iter(unread)
        clicks = []

        def observe(entry, nodes, choices):
            if "TKMailOpen" in choices:
                self.assertEqual(nodes["TKMailOpen"]["recognition"]["param"]["all_of"][1], "HomeFlag")
                return True, {"TKMailPanel", "TKMailOpen"} if can_open else set()
            if "TKMailCollect" in choices:
                self.assertEqual(nodes["TKMailCollect"]["recognition"]["param"]["all_of"][0], "CollectMailAwards")
                clicks.append("claim")
                return True, {"TKMailCollect"} if claim else set()
            if "TKMailAward" in choices:
                return True, {"TKMailAward"} if award else set()
            if "TKMailEmpty" in choices:
                item = next(unread)
                if item == "empty":
                    return True, {"TKMailEmpty"}
                if item is None:
                    return True, set()
                label = SimpleNamespace(text="未读邮件："+str(item), score=.99)
                tasker.get_latest_node.return_value.recognition.filtered_results = [label]
                return True, {"TKMailUnread"}
            return True, {"TKMailPanel"}

        job.task = observe
        job.mailbox()
        return emit.call_args.kwargs, clicks

    def test_empty_and_already_read_do_not_attempt_claim(self):
        for n in (0, "empty"):
            with self.subTest(n=n):
                result, clicks = self.run_mail([n])
                self.assertEqual(result["phaseState"], "skipped")
                self.assertFalse(clicks)

    def test_receipt_and_remaining_count_are_independently_verified(self):
        for remaining, award, expected, message in [
                (0, True, "done", "发奖弹窗"),
                (0, False, "done", "未见物品发奖"),
                (1, True, "unverified", "已看到邮箱发奖"),
                (None, False, "unverified", "附件发奖待核实")]:
            with self.subTest(remaining=remaining, award=award):
                result, clicks = self.run_mail([2, remaining], award)
                self.assertEqual(result["phaseState"], expected)
                self.assertIn(message, result["message"])
                self.assertEqual(clicks, ["claim"])

    def test_unknown_entry_or_claim_stays_unverified(self):
        for open_mail, claim in [(False, True), (True, False)]:
            result, _ = self.run_mail([None], can_open=open_mail, claim=claim)
            self.assertEqual(result["phaseState"], "unverified")

    def test_fresh_daily_runs_mail_after_all_other_rewards_before_logout(self):
        job = Commission(None, None, threading.Event(), Mock(), None, None, None)
        job.home = Mock(return_value=(True, False))
        sequence = []
        for name in ("free_analysis", "rotate_materials", "wilderness", "task_awards", "dream_weekly", "revelry", "jukebox", "mailbox", "exit_game"):
            setattr(job, name, Mock(side_effect=lambda *a, _phase=name: sequence.append(_phase)))
        with patch("mumu_daily.authenticate"):
            job.run({"mode":"daily", "count":1, "target":{"kind":"mainline"}}, {}, None, Mock(), Mock())
        self.assertEqual(sequence[-6:], ["task_awards", "dream_weekly", "revelry", "jukebox", "mailbox", "exit_game"])
