import runpy
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

DIST = Path(__file__).resolve().parents[1] / "dist"
sys.path.insert(0,str(DIST))
from mumu_daily import Commission
from mumu_login import OtherDeviceLogin, sdk_other_device
worker = runpy.run_path(str(DIST / "mumu-worker.py"))


class SessionConflictTests(unittest.TestCase):
    def test_native_sdk_requires_explicit_text_and_button(self):
        self.assertTrue(sdk_other_device([{"text":"您的帐号在其他地方登录"},{"text":"确定"}]))
        self.assertFalse(sdk_other_device([{"text":"网络连接异常，请重新登录"},{"text":"确定"}]))
        self.assertFalse(sdk_other_device([{"text":"您的帐号在其他地方登录","class":"android.widget.EditText"},{"text":"确定"}]))
        self.assertFalse(sdk_other_device([{"text":"您的帐号在其他地方登录"}]))

    def test_recognized_dialog_stops_active_job_before_further_battle_input(self):
        playback=worker["BattlePlayback"](Mock(),threading.Event(),Mock(),Mock)
        playback.watch_login=True
        playback.guard, playback.probe_conflict, playback.stop_job=Mock(),Mock(return_value=True),Mock()
        job=Mock(done=False)
        with self.assertRaises(OtherDeviceLogin):
            playback.wait(job)
        playback.guard.poll.assert_not_called()
        job.wait.assert_called_once()
        playback.stop_job.assert_called_once()

    def test_login_conflict_keeps_the_order_unsettled_and_never_logs_out_owner(self):
        rows=[]
        com=Commission(Mock(),Mock(),threading.Event(),lambda **r:rows.append(r),None,None,None)
        with patch("mumu_daily.authenticate",side_effect=OtherDeviceLogin()), patch.object(com,"exit_game") as leave:
            com.run({"mode":"daily","target":{}},{"account":"example","password":"example"},None,None,None)
        self.assertEqual(rows[-1]["state"],"incomplete")
        self.assertTrue(rows[-1]["sessionConflict"]["beforeGameplay"])
        self.assertEqual(rows[-1]["completed"],0)
        leave.assert_not_called()

    def test_conflict_only_closes_requested_instance_and_preserves_worker_evidence(self):
        rows=[]
        event={"kind":"other-device","beforeGameplay":False,"occurredAt":"2026-11-26T04:00:00Z"}
        def run(*args, report):
            report(state="incomplete",sessionConflict=event,completed=1,message="账号已异地登录")
        reply=Mock(return_value={"state":"stopped","message":"本机实例已停止"})
        worker["run_order"](None,None,{"mode":"daily","closeEmulator":True},None,None,{},run=run,shutdown=reply,report=lambda **r:rows.append(r))
        reply.assert_called_once()
        self.assertEqual(rows[-2]["phaseState"],"done")
        self.assertEqual(rows[-1]["state"],"incomplete")
        self.assertEqual(rows[-1]["completed"],1)
        self.assertEqual(rows[-1]["sessionConflict"],event)
