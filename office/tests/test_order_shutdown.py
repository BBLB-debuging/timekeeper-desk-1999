import json
import runpy
import subprocess
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / "dist" / "mumu-worker.py"))
run_order = worker["run_order"]
order_args = SimpleNamespace(adb="adb.exe", address="127.0.0.1:16384", node="node.exe")
order = {"mode": "daily", "closeEmulator": True}
totals = {
    "completed": 2, "freeCompleted": 1, "freeRemaining": 0,
    "materialResults": [{"stage": "13-20E", "completed": 1}, {"stage": "14-20E", "completed": 1}],
}


class OrderShutdownTest(unittest.TestCase):
    def test_main_holds_device_lock_through_game_cleanup_and_confirmed_shutdown(self):
        events = []
        receipts = []

        @contextmanager
        def device_lock(address):
            self.assertEqual(address, order_args.address)
            events.append("lock")
            try:
                yield
            finally:
                events.append("unlock")

        def execute(*args, report):
            events.append("execute")
            report(phase="logout", phaseState="done", message="已登出")
            report(state="done", message="已完成日常", **totals)
            self.assertNotIn("done", [row.get("state") for row in receipts])
            events.append("cleanup")

        def shutdown(args):
            self.assertEqual(args.address, order_args.address)
            self.assertEqual(events, ["lock", "execute", "cleanup"])
            self.assertEqual(receipts[-1]["state"], "closing")
            events.append("shutdown")
            return {"state": "stopped", "instance": 0, "message": "已核对实例退出"}

        def report(**row):
            receipts.append(row)
            if row.get("state") == "done":
                events.append("done")

        def integration(*args):
            run_order(*args, run=execute, shutdown=shutdown, report=report)

        argv = ["worker", "--root", ".", "--adb", order_args.adb, "--address", order_args.address,
                "--node", order_args.node, "--preset", json.dumps(order)]
        main = worker["main"]
        with patch.dict(main.__globals__, device_lock=device_lock, run_order=integration,
                        device_state=lambda args: ("ready", "")), patch.object(sys, "argv", argv), \
                patch.object(sys, "stdout", Mock()):
            main()
        self.assertEqual(events, ["lock", "execute", "cleanup", "shutdown", "done", "unlock"])
        self.assertEqual(receipts[-2]["phaseState"], "done")
        for key, value in totals.items():
            self.assertEqual(receipts[-1][key], value)

    def test_no_shutdown_requested_uses_the_original_game_flow(self):
        for preset in [{"mode": "daily"}, {"mode": "daily", "closeEmulator": False}]:
            with self.subTest(preset=preset):
                run, shutdown = Mock(), Mock()
                run_order(order_args, ".", preset, None, {}, {}, run=run, shutdown=shutdown)
                run.assert_called_once_with(order_args, ".", preset, None, {}, {})
                shutdown.assert_not_called()

    def test_unconfirmed_logout_or_game_result_preserves_scene_and_settlements(self):
        for state, logout, expected in [("done", None, "incomplete"), ("done", "unverified", "incomplete"),
                                        ("failed", "done", "failed"), ("incomplete", "done", "incomplete"),
                                        ("blocked", None, "blocked"), ("stopped", None, "stopped")]:
            with self.subTest(state=state, logout=logout):
                rows, shutdown = [], Mock()
                def execute(*args, report):
                    if logout:
                        report(phase="logout", phaseState=logout, message="登出回执")
                    report(state=state, message="游戏结果", **totals)
                run_order(order_args, ".", order, None, {}, {}, run=execute, shutdown=shutdown,
                          report=lambda **row: rows.append(row))
                shutdown.assert_not_called()
                self.assertEqual((rows[-2]["phase"], rows[-2]["phaseState"]), ("closeEmulator", "skipped"))
                self.assertEqual(rows[-1]["state"], expected)
                self.assertEqual(rows[-1]["materialResults"], totals["materialResults"])

    def test_shutdown_timeout_or_manual_status_preserves_game_receipts(self):
        for failure in ["manual", "timeout"]:
            with self.subTest(failure=failure):
                rows = []
                def execute(*args, report):
                    report(phase="logout", phaseState="done", message="已登出")
                    report(state="done", message="日常已结算", **totals)
                shutdown = Mock(return_value={"state": "manual", "message": "请核实关停"})
                if failure == "timeout":
                    shutdown.side_effect = subprocess.TimeoutExpired("shutdown", 105)
                run_order(order_args, ".", order, None, {}, {}, run=execute, shutdown=shutdown,
                          report=lambda **row: rows.append(row))
                shutdown.assert_called_once_with(order_args)
                self.assertEqual([row["state"] for row in rows if "state" in row], ["closing", "incomplete"])
                self.assertEqual((rows[-2]["phase"], rows[-2]["phaseState"]), ("closeEmulator", "unverified"))
                self.assertEqual(rows[-1]["materialResults"], totals["materialResults"])
                self.assertEqual(rows[-1]["freeCompleted"], 1)
