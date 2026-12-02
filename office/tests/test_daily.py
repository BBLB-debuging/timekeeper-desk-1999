import sys
import threading
import runpy
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_daily import BEIJING, Commission, game_day


def dummy():
    job = Commission(None, None, threading.Event(), Mock(), None, None, "game")
    job.home = Mock(return_value=(True, False))
    job.revelry = Mock()
    job.dream_weekly = Mock()
    job.leave_analysis_result = Mock(return_value=True)
    return job


class DailyTest(unittest.TestCase):
    def test_standalone_limbo_preserves_wins_and_exits_only_after_safe_handoff(self):
        for outcome in ("safe", "pending", "exception"):
            with self.subTest(outcome=outcome):
                job = dummy()
                job.exit_game = Mock()
                wins = [{"floor": 4, "half": 2, "team": 2}]
                def battle(commission, config):
                    reason = "manual" if outcome == "safe" else "pending"
                    commission.record_limbo(wins, {"reason": reason, "floor": 5})
                    if outcome == "exception":
                        raise RuntimeError("深眠画面读取失败。")
                    commission.phase("limbo", "manual" if outcome == "safe" else "unverified", "星球 5")
                    return outcome == "safe"
                combat = Mock()
                with patch("mumu_limbo.run_limbo", side_effect=battle), patch("mumu_daily.authenticate"):
                    job.run({"mode":"limbo","limbo":{"enabled":True,"manualFrom":5}}, {}, None, combat, combat)
                combat.assert_not_called()
                terminal = job.emit.call_args.kwargs
                self.assertEqual(terminal["limboCompleted"], 1)
                self.assertEqual(terminal["limboReceipts"], wins)
                self.assertNotIn("意志解析", terminal["message"])
                if outcome == "safe":
                    job.exit_game.assert_called_once()
                    self.assertEqual(terminal["state"], "done")
                else:
                    job.exit_game.assert_not_called()
                    self.assertEqual(terminal["state"], "incomplete")

    def test_daily_resume_retains_settled_limbo_without_reentry(self):
        job = dummy()
        preset = self.resume_preset(job)
        preset["limbo"] = {"enabled": True, "manualFrom": 5}
        prior = preset["resume"]["previous"]
        prior["phases"]["limbo"] = {"state": "manual", "message": "从 EX-5 起手动挑战。"}
        prior["limboProgress"] = {"reason": "manual", "floor": 4}
        with self.assertRaises(ValueError):
            job.restore_daily(preset)
        prior["limboProgress"]["floor"] = 5
        prior["limboReceipts"] = [{"floor": 4, "half": 2, "team": 2}]
        self.assertEqual(job.restore_daily(preset), {"freeAnalysis", "logout"})
        self.assertEqual(job.receipt()["limboCompleted"], 1)
        self.assertEqual(job.receipt()["limboProgress"], prior["limboProgress"])

    def test_limbo_scene_continuation_never_navigates_home_or_authenticates(self):
        for session in ("same", "changed"):
            with self.subTest(session=session):
                job = dummy()
                job.limbo_process = Mock(return_value=session)
                job.exit_game = Mock()
                scope = {"day":job.day,"session":"same","floor":1,"receipts":[{"floor":1,"half":1,"team":1}],
                         "progress":{"reason":"unknown"},"resetConfirmed":True,"resetAttempted":True,"hadPossibleEntry":False}
                config = {"enabled":True,"manualFrom":5,"testFloor":1}
                with patch("mumu_daily.foreground", return_value="game"), patch("mumu_daily.game_foreground", return_value=True), \
                        patch("mumu_daily.official_sdk", return_value=False), patch("mumu_daily.authenticate") as auth, \
                        patch("mumu_limbo.run_limbo", return_value=False) as battle:
                    job.run({"mode":"limbo","limbo":config,"limboResume":scope}, {}, None, Mock(), Mock())
                auth.assert_not_called()
                job.home.assert_not_called()
                job.exit_game.assert_not_called()
                if session == "same":
                    battle.assert_called_once_with(job, config, resume=scope)
                else:
                    battle.assert_not_called()
                self.assertEqual(job.emit.call_args.kwargs["limboReceipts"], scope["receipts"])

    def test_disc_claim_receipt_accepts_expanded_footer_only_on_daily_tasks_tab(self):
        for clicked, state in ((False, "skipped"), (True, "done")):
            job = dummy()
            job.resource = Mock()
            job.resource.get_node_data.return_value = {"recognition": {"type": "OCR"}}
            job.phase = Mock()
            hits = {"TKJukeboxNoClaimSlot"}
            if clicked:
                hits.add("TKClaimWhite")
            job.task = Mock(return_value=(True, hits))
            job.collect_tab("jukebox", "读碟时间", [1030,42,214,80], [1036,63,10,10])
            grammar = job.task.call_args.args[1]
            self.assertNotIn("TKVisitRevelry", grammar["TKClaimWhite"]["next"])
            self.assertNotIn("action", grammar["TKJukeboxNoClaimSlot"])
            self.assertIn("TKJukeboxNoClaimSlot", grammar["TKActiveTab"]["next"])
            self.assertEqual(job.phase.call_args.args[:2], ("jukebox", state))

    def test_network_recovery_is_specific_and_limited_to_one_attempt_per_run(self):
        job = dummy()
        del job.home
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.current_phase = "material"
        job.task = Mock(return_value=(True, {"TKHomeReconnect","TKHome"}))
        self.assertTrue(job.home()[0])
        rule = job.task.call_args.args[1]["TKHomeReconnect"]
        self.assertEqual(rule["max_hit"],1)
        self.assertIn("确认重新连接",str(rule["recognition"]))
        job.home()
        self.assertNotIn("TKHomeReconnect",job.task.call_args.args[1])

    def test_dream_weekly_payout_must_follow_a_claim(self):
        for pages, status in [
                (["Hub"], "skipped"),
                (["Report","Claim",None,"Hub"], "unverified"),
                (["Report","Label","Payout","Report","Notice","Hub"], "done")]:
            with self.subTest(status=status):
                job = dummy()
                ui = Mock()
                ui.match.side_effect = pages
                ui.do.return_value = True
                with patch("mumu_limbo.LimboUI",return_value=ui):
                    Commission.dream_weekly(job)
                self.assertEqual(job.emit.call_args.kwargs["phaseState"], status)
                self.assertEqual(job.emit.call_args.kwargs["phase"], "dreamWeekly")
                if status=="skipped":
                    ui.do.assert_not_called()

    def resume_preset(self, job):
        settled = {"state": "done", "message": "原单已核实"}
        phases = {name: settled for name in ("login", "material", "wilderness", "dailyTasks", "weeklyTasks",
                                             "jukebox", "focus", "logout")}
        phases["freeAnalysis"] = {"state": "unverified", "message": "未确认本游戏日意志解析 07 剩余免费次数。"}
        return {"mode": "daily", "count": 999, "resume": {"day": job.day, "steps": ["freeAnalysis", "logout"],
                "previous": {"analysisDay": job.day, "phases": phases, "freeBefore": 2, "freeRemaining": None,
                             "freeCompleted": 1, "completed": 3, "extraCompleted": 0,
                             "materialResults": [{"stage":"13-20", "completed":2, "state":"insufficient"},
                                                 {"stage":"14-20", "completed":1, "state":"insufficient"}]}}}

    def test_resume_reconciles_visible_ticket_and_preserves_other_receipts(self):
        for actual, wins, state in ((1, 1, "done"), (2, 0, "incomplete"), (0, 0, "incomplete"), (None, 0, "incomplete")):
            with self.subTest(actual=actual):
                job = dummy()
                preset = self.resume_preset(job)
                job.scheduled_start_block = Mock(return_value=None)
                job.read_free_balance = Mock(side_effect=[actual, 0])
                job.win_one_free = Mock(return_value=True)
                for method in ("rotate_materials", "wilderness", "task_awards", "jukebox", "exit_game"):
                    setattr(job, method, Mock())
                combat = Mock()
                with patch("mumu_daily.authenticate") as login:
                    job.run(preset, {}, None, combat, combat)
                login.assert_called_once()
                job.exit_game.assert_called_once()
                for method in (job.rotate_materials, job.wilderness, job.task_awards, job.jukebox, combat):
                    method.assert_not_called()
                self.assertEqual(job.win_one_free.call_count, wins)
                self.assertEqual(job.emit.call_args.kwargs["state"], state)
                self.assertEqual(job.free, 1 + wins)
                self.assertEqual(job.material_results, preset["resume"]["previous"]["materialResults"])
                self.assertEqual(job.material, 3)

    def test_resume_never_dispatches_with_inconsistent_or_ambiguous_previous_entry(self):
        for case in ("unknown-victory", "in-flight", "day-changed", "material-running", "extra-spend", "untrusted-zero"):
            with self.subTest(case=case):
                job = dummy()
                preset = self.resume_preset(job)
                plan = preset["resume"]
                previous = plan["previous"]
                if case == "unknown-victory":
                    previous["phases"]["freeAnalysis"]["message"] = "此次胜负待核实"
                elif case == "in-flight":
                    previous["freeUncertainEntry"] = True
                elif case == "day-changed":
                    plan["day"] = "2000-01-01"
                elif case == "material-running":
                    previous["materialResults"][0]["state"] = "running"
                elif case == "extra-spend":
                    plan["steps"].append("material")
                else:
                    previous["freeCompleted"] = 0
                with patch("mumu_daily.authenticate") as login:
                    job.run(preset, {}, None, Mock(), Mock())
                login.assert_not_called()
                job.home.assert_not_called()
                self.assertEqual(job.emit.call_args.kwargs["state"], "blocked")

    def test_focus_only_resume_never_claims_reading_rewards(self):
        job = dummy()
        job.task = Mock(return_value=(True, {"TKInsideJukebox"}))
        job.collect_tab = Mock()
        job.jukebox({"focus"})
        self.assertEqual([c.args[0] for c in job.collect_tab.call_args_list], ["focus"])

    def test_cold_login_waits_out_splash_and_never_navigates_a_native_form(self):
        job = dummy()
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.stop = Mock()
        job.stop.wait.return_value = False
        job.open_panel = Mock()
        job.task = Mock(return_value=(False, set()))
        with patch("mumu_daily.foreground", side_effect=["com.shenlan.m.reverse1999/.Unity",
                "com.shenlan.m.reverse1999/.Unity", "com.shenlan.m.reverse1999/.AccountControllerActivity"]):
            job.cold_login_panel()
        job.open_panel.assert_not_called()
        self.assertEqual([c.args[0] for c in job.task.call_args_list], ["TKColdInspect"])

    def test_cold_recovery_cannot_leave_an_unrecognized_battle(self):
        job = dummy()
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.stop = Mock()
        job.stop.wait.return_value = False
        job.open_panel = Mock()
        job.task = Mock(return_value=(False,set()))
        with (patch("mumu_daily.foreground",return_value="com.shenlan.m.reverse1999/.GamePlayerActivity"),
              patch("mumu_daily.monotonic",side_effect=[0,1,101])):
            with self.assertRaisesRegex(RuntimeError,"未能.*确认"):
                job.cold_login_panel()
        job.open_panel.assert_not_called()
        nodes = job.task.call_args.args[1]
        self.assertNotIn("BackButton",nodes["TKColdInspect"]["next"])
        self.assertNotIn("HomeButton",nodes["TKColdInspect"]["next"])
        self.assertTrue(all("action" not in n for n in nodes.values()))

    def test_cold_calendar_then_same_role_continues_without_switch(self):
        for stuck in (False, True):
            with self.subTest(stuck=stuck):
                job = dummy()
                job.stop = Mock()
                job.stop.wait.return_value = False
                job.resource = Mock()
                job.resource.get_node_data.return_value = {"recognition": {}}
                job.open_panel = Mock()
                job.home_uid = Mock(return_value="987654321")
                calendar = (True, {"TKColdCalendar"})
                dismiss = (True, {"TKCloseCalendar"})
                job.task = Mock(side_effect=([calendar,dismiss,calendar,dismiss,calendar] if stuck
                                             else [calendar,dismiss,(True, {"TKColdHome"})]))
                with patch("mumu_daily.foreground", return_value="com.shenlan.m.reverse1999/.GamePlayerActivity"), \
                     patch("mumu_daily.account_role", return_value="same") as identity:
                    if stuck:
                        with self.assertRaisesRegex(RuntimeError, "签到月历"):
                            job.cold_login_panel("test-user")
                        identity.assert_not_called()
                    else:
                        self.assertEqual(job.cold_login_panel("test-user"), "verified-session")
                        identity.assert_called_once_with("test-user", "987654321")
                        self.assertTrue(job.calendar_dismissed)
                    job.open_panel.assert_not_called()

    def test_unassociated_home_after_reward_preserves_session(self):
        job = dummy()
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.stop = Mock()
        job.stop.wait.return_value = False
        job.home_uid = Mock(return_value=None)
        job.open_panel = Mock()
        job.task = Mock(side_effect=[(True, {"TKColdObtainedAwards"}), (True, {"ObtainedAwards"}),
                                     (True, {"TKColdHome"})])
        with patch("mumu_daily.foreground", return_value="com.shenlan.m.reverse1999/.Unity"):
            with self.assertRaisesRegex(RuntimeError, "已保留登录"):
                job.cold_login_panel("test-user")
        job.open_panel.assert_not_called()

    def test_daily_resumes_from_verified_home_before_running_free_analysis(self):
        job = dummy()
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.task = Mock(return_value=(True, {"TKColdHome"}))
        job.home_uid = Mock(return_value="876543210")
        job.open_panel = Mock()
        steps = []
        job.free_analysis = Mock(side_effect=lambda *args: steps.append("freeAnalysis"))
        job.exit_game = Mock(side_effect=lambda keep: steps.append("finish"))
        for name in ("wilderness", "task_awards", "jukebox", "mailbox"):
            setattr(job, name, Mock())
        game = "com.shenlan.m.reverse1999/.Unity"
        with (patch("mumu_login.foreground", return_value=game), patch("mumu_daily.foreground", return_value=game),
              patch("mumu_login.input_field") as fill, patch("mumu_daily.account_role", return_value="same") as identity):
            job.run({"mode":"daily", "count":1, "targets":[]}, {"account":"demo","password":"test"}, None, Mock(), Mock())
        identity.assert_called_once_with("demo", "876543210")
        fill.assert_not_called()
        job.open_panel.assert_not_called()
        self.assertEqual(steps, ["freeAnalysis", "finish"])
        self.assertEqual(job.emit.call_args.kwargs["state"], "done")

    def test_home_identity_requires_two_matching_high_confidence_readings(self):
        for second, score, expected in [("876543210", .99, "876543210"), ("876543211", .99, None),
                                        ("876543210", .80, None)]:
            with self.subTest(second=second, score=score):
                job = dummy()
                job.resource = Mock()
                job.resource.get_node_data.return_value = {"recognition": {}}
                job.task = Mock(return_value=(True, {"TKIdentityUID","TKIdentityStillHome"}))
                job.tasker = Mock()
                readings = []
                for uid, confidence in [("876543210", .98), (second, score)]:
                    node = Mock()
                    node.recognition.filtered_results = [Mock(text="ID:" + uid, score=confidence)]
                    readings.append(node)
                job.tasker.get_latest_node.side_effect = readings
                self.assertEqual(job.home_uid(), expected)

    def test_cold_signed_out_title_uses_one_entry_then_switches_cached_session(self):
        job = dummy()
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}, "action": "Click", "next":["Confirm"]}
        job.stop = Mock()
        job.stop.wait.return_value = False
        job.open_panel = Mock()
        job.home_uid = Mock(return_value="987654321")
        job.task = Mock(side_effect=[(True, {"TKColdTitle"}), (True, {"TKColdEnterTitle"}), (True, {"TKColdTitle"}),
                                     (True, {"TKColdHome"})])
        with patch("mumu_daily.foreground", return_value="com.shenlan.m.reverse1999/.Unity"), \
             patch("mumu_daily.account_role", return_value="other") as identity:
            job.cold_login_panel("second-user")
            identity.assert_called_once_with("second-user", "987654321")
        self.assertEqual([c.args[0] for c in job.task.call_args_list],
                         ["TKColdInspect", "TKColdVerifyTitle", "TKColdInspect", "TKColdInspect"])
        self.assertNotIn("next", job.task.call_args_list[1].args[1]["TKColdEnterTitle"])
        job.open_panel.assert_called_once()

    def test_game_day_uses_four_in_beijing(self):
        self.assertEqual(game_day(datetime(2026, 11, 26, 3, 59, tzinfo=BEIJING)), "2026-11-25")
        self.assertEqual(game_day(datetime(2026, 11, 26, 4, 0, tzinfo=BEIJING)), "2026-11-26")

    def test_limited_rotation(self):
        job = dummy()
        order = []
        def win(item):
            order.append(item["stage"])
            return "won"
        job.rotate_materials([{"stage": k} for k in "ABC"], {"count": 5}, win)
        self.assertEqual(order, list("ABCAB"))
        self.assertEqual([s["completed"] for s in job.material_results], [2, 2, 1])

    def test_different_costs_until_no_target_can_run(self):
        job = dummy()
        ap = 61
        def spend(item):
            nonlocal ap
            cost = {"A": 25, "B": 18}[item["stage"]]
            if ap < cost:
                return "insufficient"
            ap -= cost
            return "won"
        job.rotate_materials([{"stage": k} for k in "AB"], {"count": 999, "budget": "all"}, spend)
        self.assertEqual(ap, 0)
        self.assertEqual(job.material, 3)
        self.assertFalse(job.issues)
        self.assertEqual([s["completed"] for s in job.material_results], [1, 2])

    def test_unknown_receipt_never_retries_uncertain_stage(self):
        job = dummy()
        run = Mock(side_effect=["won", "unverified"])
        job.rotate_materials([{"stage": "A"}, {"stage": "B"}], {"count": 6}, run)
        self.assertEqual(run.call_count, 2)
        self.assertEqual(job.material, 1)
        self.assertTrue(job.issues)

    def test_free_quota_uses_remaining_and_verifies_final_balance(self):
        for start in (0, 1, 2):
            with self.subTest(start=start):
                job = dummy()
                job.read_free_balance = Mock(side_effect=list(range(start, -1, -1)))
                job.win_one_free = Mock(return_value=True)
                job.free_analysis(None, 2)
                self.assertEqual(job.free, start)
                self.assertEqual(job.win_one_free.call_count, start)
                self.assertEqual(job.free_before, start)
                self.assertEqual(job.free_remaining, 0)
                self.assertFalse(job.issues)

    def test_activity_receipts_are_independent_and_require_payout(self):
        for weekly_outcome, weekly_state, expect_weekly_claims in (
                ("empty", "skipped", 0), ("all-claimed", "skipped", 0),
                ("uncertain", "unverified", 1), ("wrong-tab", "unverified", 0)):
            with self.subTest(weekly_outcome=weekly_outcome):
                job = dummy()
                job.stop = Mock()
                job.stop.wait.return_value = False
                job.resource, job.tasker = Mock(), Mock()
                job.resource.get_node_data.return_value = {"recognition": {}}
                current = None
                clicks = {"dailyTasks": 0, "weeklyTasks": 0}

                def task(entry, nodes, observed):
                    nonlocal current
                    if entry == "TKEnterTaskList":
                        return True, {"TKTaskListOpen"}
                    if entry == "TKSelectActivePeriod":
                        gate = nodes["TKSwitchActivePeriod"]["recognition"]["param"]["all_of"][0]
                        day = "每日" in gate["recognition"]["param"]["expected"][0]
                        current = "dailyTasks" if day else "weeklyTasks"
                        return True, {"TKSwitchActivePeriod"}
                    if entry == "TKCheckTaskTabs":
                        if current == "weeklyTasks" and weekly_outcome == "wrong-tab":
                            return False, set()
                        return True, {"TKTaskTabs"}
                    if entry == "TKReadActivityReward":
                        if current == "weeklyTasks" and weekly_outcome == "all-claimed":
                            return True, {"TKActivityComplete"}
                        empty = clicks[current] or (current == "weeklyTasks" and weekly_outcome == "empty")
                        return True, {"TKActivityIdle" if empty else "TKActivityClaim"}
                    if entry == "TKClaimActivityReward":
                        self.assertEqual(nodes[entry]["next"], ["TKActivityClaimClick"])
                        clicks[current] += 1
                        if current == "dailyTasks":
                            return True, {"TKActivityClaimClick", "TKActivityPayout"}
                        return False, {"TKActivityClaimClick"}
                    self.fail(entry)

                job.task = task
                job.task_awards()
                phases = {call.kwargs["phase"]: call.kwargs for call in job.emit.call_args_list}
                self.assertEqual(phases["dailyTasks"]["phaseState"], "done")
                self.assertEqual(phases["weeklyTasks"]["phaseState"], weekly_state)
                if weekly_outcome == "all-claimed":
                    self.assertIn("已领取全部奖励", phases["weeklyTasks"]["message"])
                self.assertEqual(clicks, {"dailyTasks": 1, "weeklyTasks": expect_weekly_claims})

    def test_unrecognized_activity_panel_verifies_neither_period(self):
        job = dummy()
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.task = Mock(return_value=(True, set()))
        job.task_awards()
        self.assertEqual([call.kwargs["phase"] for call in job.emit.call_args_list], ["dailyTasks", "weeklyTasks"])
        self.assertTrue(all(call.kwargs["phaseState"] == "unverified" for call in job.emit.call_args_list))

    def test_free_counter_must_decrease(self):
        job = dummy()
        job.read_free_balance = Mock(side_effect=[2, 2])
        job.win_one_free = Mock(return_value=True)
        job.free_analysis(None, 2)
        self.assertEqual(job.free, 1)
        self.assertTrue(job.issues)

    def test_confirmed_second_victory_is_credited_even_if_result_does_not_close(self):
        job = dummy()
        job.free_before, job.free = 2, 1
        job.read_free_balance = Mock(return_value=1)
        job.win_one_free = Mock(return_value=True)
        job.leave_analysis_result.return_value = False
        self.assertIs(job.free_analysis(None, 2, expected=1), False)
        self.assertEqual((job.free, job.free_remaining, job.free_uncertain_entry), (2, None, False))
        job.win_one_free.assert_called_once_with(1)
        job.home.assert_not_called()

    def test_resume_after_second_win_closes_verified_result_and_only_reads_balance(self):
        for balance in (0, 1):
            with self.subTest(balance=balance):
                job = dummy()
                preset = self.resume_preset(job)
                prior = preset["resume"]["previous"]
                prior.update(freeCompleted=2, freeUncertainEntry=False)
                prior["phases"]["freeAnalysis"]["message"] = "未返回主界面，无法复核剩余券数。"
                def inspect():
                    self.assertTrue(job.can_recover_analysis_result)
                    job.recover_analysis_result = True
                job.scheduled_start_block = inspect
                job.read_free_balance = Mock(return_value=balance)
                job.win_one_free, job.exit_game, job.rotate_materials = Mock(), Mock(), Mock()
                with patch("mumu_daily.authenticate") as login:
                    job.run(preset, {}, None, Mock(), Mock())
                job.leave_analysis_result.assert_called_once()
                login.assert_called_once()
                job.read_free_balance.assert_called_once()
                job.win_one_free.assert_not_called()
                job.rotate_materials.assert_not_called()
                self.assertEqual(job.free, 2)
                self.assertEqual(job.emit.call_args.kwargs["state"], "done" if balance == 0 else "incomplete")

    def test_failed_cleanup_of_original_result_leaves_scene_and_skips_login(self):
        job = dummy()
        preset = self.resume_preset(job)
        preset["resume"]["previous"].update(freeCompleted=2, freeUncertainEntry=False)
        job.scheduled_start_block = lambda: setattr(job, "recover_analysis_result", True)
        job.leave_analysis_result.return_value = False
        job.read_free_balance, job.win_one_free, job.exit_game = Mock(), Mock(), Mock()
        with patch("mumu_daily.authenticate") as login:
            job.run(preset, {}, None, Mock(), Mock())
        for method in (login, job.home, job.read_free_balance, job.win_one_free, job.exit_game):
            method.assert_not_called()
        self.assertEqual(job.emit.call_args.kwargs["freeCompleted"], 2)
        self.assertEqual(job.emit.call_args.kwargs["state"], "blocked")

    def test_prior_verified_login_only_restores_two_wins_and_still_requires_login(self):
        for wins, trusted, can_run in ((2, True, True), (1, True, False), (2, False, False)):
            job = dummy()
            preset = self.resume_preset(job)
            prior = preset["resume"]["previous"]
            prior.update(freeCompleted=wins, priorLoginVerified=trusted, freeUncertainEntry=False)
            prior["phases"]["login"] = {"state":"failed", "message":"本次登录失败"}
            job.scheduled_start_block = Mock(return_value=None)
            job.read_free_balance = Mock(return_value=0)
            job.win_one_free, job.exit_game = Mock(), Mock()
            with patch("mumu_daily.authenticate") as login:
                job.run(preset, {}, None, Mock(), Mock())
            self.assertEqual(login.call_count, int(can_run))
            self.assertEqual(job.read_free_balance.call_count, int(can_run))
            job.win_one_free.assert_not_called()
            self.assertEqual(job.emit.call_args.kwargs["state"], "done" if can_run else "blocked")

    def test_free_replay_without_victory_preserves_screen_and_previous_settlement(self):
        job = dummy()
        job.read_free_balance = Mock(side_effect=[2, 1, 0])
        job.win_one_free = Mock(side_effect=[True, False])
        job.rotate_materials = Mock()
        job.exit_game = Mock()
        with patch("mumu_daily.authenticate"):
            job.run({"mode": "daily", "count": 5, "target": {"kind":"mainline"}},
                    {}, "navigate to stage", None, None)
        self.assertEqual([call.args for call in job.read_free_balance.call_args_list],
                         [("navigate to stage",), ("navigate to stage",), (None,)])
        self.assertEqual(job.win_one_free.call_count, 2)
        self.assertEqual(job.free, 1)
        self.assertEqual(job.free_remaining, 0)
        self.assertEqual(job.emit.call_args.kwargs["state"], "incomplete")
        self.assertIn("此次胜负待核实", job.emit.call_args.kwargs["message"])
        job.rotate_materials.assert_not_called()
        job.exit_game.assert_not_called()

    def test_free_counter_reset_never_adds_an_attempt(self):
        job = dummy()
        job.read_free_balance = Mock(return_value=2)
        job.win_one_free = Mock()
        with patch("mumu_daily.game_day", side_effect=[job.day, "next day"]):
            job.free_analysis(None, 2)
        job.win_one_free.assert_not_called()
        self.assertTrue(job.issues)

    def test_legacy_analysis_never_farms_paid(self):
        job = dummy()
        for method in ("free_analysis", "wilderness", "task_awards", "jukebox", "mailbox", "exit_game"):
            setattr(job, method, Mock())
        run = Mock()
        with patch("mumu_daily.authenticate"):
            job.run({"mode": "daily", "count": 2, "target": {"kind": "analysis"},
                     "extra": {"mode": "target", "target": {"kind": "analysis"}}}, {}, None, run, run)
        run.assert_not_called()
        job.free_analysis.assert_called_once_with(None, 2)
        job.exit_game.assert_called_once_with(False)

    def test_retained_session_exits_process_without_sdk_logout(self):
        job = dummy()
        job.args = SimpleNamespace(address="127.0.0.1:1234")
        job.adb = Mock(side_effect=[SimpleNamespace(returncode=0),
                       SimpleNamespace(returncode=1, stdout="", stderr="")])
        job.open_panel = Mock()
        job.exit_game(True)
        job.open_panel.assert_not_called()
        self.assertEqual(job.adb.call_count, 2)
        self.assertEqual(job.emit.call_args.kwargs["phaseState"], "done")

    def test_busy_scheduled_job_does_not_navigate_login_or_logout(self):
        job = dummy()
        job.scheduled_start_block = Mock(return_value="玩家正在战斗")
        job.exit_game = Mock()
        with patch("mumu_daily.authenticate") as login:
            job.run({"mode":"limbo", "scheduled":True}, {}, None, Mock(), Mock())
        job.home.assert_not_called()
        login.assert_not_called()
        job.exit_game.assert_not_called()
        self.assertEqual(job.emit.call_args.kwargs["state"], "blocked")
        self.assertTrue(job.emit.call_args.kwargs["retryBeforeStart"])

    def test_restored_profile_menu_uses_only_its_verified_back_arrow(self):
        job = dummy()
        del job.home
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.task = Mock(side_effect=[(True, {"TKIdleProfileMenu"}), (True, {"TKHome"})])
        with patch("mumu_daily.foreground", return_value="com.shenlan.m.reverse1999/.GamePlayerActivity"):
            self.assertIsNone(job.scheduled_start_block())
        self.assertTrue(job.home(allow_title=True, scheduled_entry=True)[0])
        first, second = job.task.call_args_list
        guard = first.args[1]["TKIdleProfileMenu"]["recognition"]
        action = second.args[1]["TKLeaveProfileMenu"]
        self.assertEqual(guard, action["recognition"])
        self.assertEqual(guard["param"]["all_of"][0], "BackButton")
        self.assertEqual(len(guard["param"]["all_of"]), 4)
        self.assertEqual(action["action"], "Click")
        self.assertNotIn("[JumpBack]BackButton", second.args[1]["TKToHome"]["next"])

    def test_recent_android_boot_waits_read_only_for_autostarted_unity(self):
        for age, later, expected, count in [(25, "TKIdleTitle", None, 2),
                                            (40, "TKBusyCombat", "战斗", 2),
                                            (500, "TKIdleTitle", "未能确认", 1)]:
            with self.subTest(age=age, later=later):
                job = dummy()
                job.args = SimpleNamespace(address="127.0.0.1:1234")
                job.adb = Mock(return_value=SimpleNamespace(returncode=0, stdout=f"{age}.15 100.00"))
                job.resource = Mock()
                job.resource.get_node_data.return_value = {"recognition": {}}
                job.stop = Mock()
                job.stop.wait.return_value = False
                job.task = Mock(side_effect=[(False,set()), (True,{later})])
                with patch("mumu_daily.foreground", return_value="com.shenlan.m.reverse1999/.GamePlayerActivity"):
                    why = job.scheduled_start_block()
                if expected is None:
                    self.assertIsNone(why)
                else:
                    self.assertIn(expected, why)
                self.assertEqual(job.task.call_count, count)
                self.assertTrue(all(call.args[0] == "TKInspectScheduled" for call in job.task.call_args_list))

    def test_calendar_never_uses_the_stock_reward_icon_click(self):
        job = dummy()
        del job.home
        job.resource = Mock()
        job.resource.get_node_data.return_value = {"recognition": {}}
        job.task = Mock(return_value=(True, {"TKHome"}))
        self.assertEqual(job.home(allow_title=True, scheduled_entry=True), (True, False))
        route = job.task.call_args.args[1]
        next_steps = route["TKToHome"]["next"]
        self.assertNotIn("[JumpBack]Reward", next_steps)
        self.assertIn("[JumpBack]TKCloseRainInfo", next_steps)
        self.assertIn("[JumpBack]TKCloseCheckInFinished", next_steps)
        close = route["TKCloseCheckInFinished"]["recognition"]["param"]
        self.assertEqual(close["all_of"][close["box_index"]], "ClosePage")
        self.assertNotIn("[JumpBack]TKBackFromCalendar", next_steps)
        title = route["TKCloseCalendar"]
        self.assertEqual(title["action"], {"type":"Click", "param":{"target":[362,279,37,39]}})
        self.assertEqual(title["max_hit"], 2)
        self.assertEqual(title["recognition"]["param"]["all_of"][0], "Reward")
        job.task.return_value = (True, {"TKHome","TKCloseCalendar"})
        self.assertEqual(job.home(allow_title=True, scheduled_entry=True), (True, False))
        self.assertTrue(job.calendar_dismissed)

    def test_home_timeout_retains_the_observed_login_reward(self):
        job = dummy()
        job.home = Mock(return_value=(False, True))
        run = Mock()
        with patch("mumu_daily.authenticate"):
            job.run({"mode":"daily"}, {}, None, run, run)
        self.assertIn("已处理登录奖励", job.emit.call_args_list[-2].kwargs["message"])
        run.assert_not_called()

    def test_device_lock_contention_and_release(self):
        path = Path(__file__).resolve().parents[1] / "dist" / "mumu-worker.py"
        worker = runpy.run_path(str(path))
        lock = worker["device_lock"]
        with tempfile.TemporaryDirectory() as temp:
            with lock("127.0.0.1:16384", Path(temp)):
                with self.assertRaises(worker["DeviceBusy"]):
                    with lock("127.0.0.1:16384", Path(temp)):
                        self.fail("two workers acquired the same emulator")
                with lock("127.0.0.1:16500", Path(temp)):
                    pass
            with lock("127.0.0.1:16384", Path(temp)):
                pass


if __name__ == "__main__":
    unittest.main()
