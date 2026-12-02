"""Offline checks against a recorded official-client stage detail."""
import os
import runpy
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

checkout = Path(__file__).resolve().parents[1]
work = checkout / "tests" / "fixtures"
worker = runpy.run_path(str(checkout / "dist/mumu-worker.py"))


class MaterialStageTest(unittest.TestCase):
    def test_material_guard_on_recorded_stage(self):
        sample = work / "timekeeper-stage-budget.png"
        engine = Path(os.environ.get("TIMEKEEPER_M9A", work / "M9A"))
        if not sample.is_file() or not engine.is_dir():
            self.skipTest("recorded M9A stage fixture is not available")
        os.environ["MAAFW_BINARY_PATH"] = str(engine)
        try:
            import numpy as np
            from PIL import Image
            from maa.controller import CustomController
            from maa.resource import Resource
            from maa.tasker import Tasker
        except ImportError:
            self.skipTest("requires the embedded M9A Python runtime")

        class Screen(CustomController):
            def connect(self): return True
            def request_uuid(self): return "offline-material-stage"
            def screencap(self): return self.frame
            def readonly(self, *args): raise AssertionError("fixture accepts recognition only")
            start_app = stop_app = touch_down = touch_move = touch_up = swipe = click = readonly
            click_key = input_text = key_down = key_up = readonly

        Tasker.set_log_dir(str(work / "verify-daily-log"))
        screen = Screen()
        screen.frame = np.asarray(Image.open(sample).convert("RGB"))[:, :, ::-1].copy()
        self.assertTrue(screen.post_connection().wait().succeeded)
        resource = Resource()
        self.assertTrue(resource.post_bundle(engine / "resource/base").wait().succeeded)
        tasker = Tasker()
        self.assertTrue(tasker.bind(resource, screen))
        readings = []
        worker["register_material_budget"](resource, readings.append)

        def check(target):
            job = tasker.post_task("FromMaterialFixture", {
                "FromMaterialFixture": {"next": ["TKCheckMaterial"], "timeout": 700},
                "TKCheckMaterial": {
                    **worker["material_stage_guard"](target),
                    "action": {"type": "Custom", "param": {"custom_action": "TimekeeperReadMaterialBudget"}},
                },
                "TKMaterialInsufficient": {"action": "DoNothing", "next": []},
                "TKEnterMaterial": {"action": "DoNothing", "next": []},
            }).wait()
            last = tasker.get_latest_node("TKEnterMaterial")
            return job.succeeded and last and last.node_id in job.get().node_id_list

        self.assertTrue(check({"stage": "13-20E", "title": "13-20 命运的一截"}))
        self.assertEqual(readings[-1], {"chapter": "13TH", "episode": "20", "difficulty": "厄险",
                                       "title": "命运的一截", "availableAP": 188, "costAP": 25})
        self.assertTrue(check({"stage": "13-20E"}))
        self.assertFalse(check({"stage": "14-20E"}))
        self.assertFalse(check({"stage": "13-20E", "title": "13-20 叛逆的剑"}))
        self.assertEqual(len(readings), 2)
        shifted = work / "stage-detail-14-20.jpg"
        if shifted.is_file():
            screen.frame = np.asarray(Image.open(shifted).convert("RGB"))[:, :, ::-1].copy()
            self.assertFalse(check({"stage": "14-20E", "title": "14-20 叛逆的剑"}))
            self.assertEqual(readings[-1], {"chapter": "14TH", "episode": "20", "difficulty": "厄险",
                                           "title": "叛逆的剑", "availableAP": 7, "costAP": 25})

        # Exercise the exact branch used when the game displays less than the
        # entry price, and the boundary where one last run is affordable.
        registered = {}
        def register(name):
            def save(action):
                registered[name] = action()
                return action
            return save
        worker["register_material_budget"](SimpleNamespace(custom_action=register), readings.append)
        action = registered["TimekeeperReadMaterialBudget"]
        for available, next_node in [(24, "TKMaterialInsufficient"), (25, "TKEnterMaterial")]:
            sub = [SimpleNamespace(hit=True, best_result=SimpleNamespace(text=text))
                   for text in ("开始行动", "14TH", "20", "叛逆的剑", "厄险", str(available), "-25")]
            args = SimpleNamespace(node_name="TKCheckMaterial",
                                   reco_detail=SimpleNamespace(best_result=SimpleNamespace(sub_results=sub)))
            context = Mock()
            context.override_next.return_value = True
            self.assertTrue(action.run(context, args))
            context.override_next.assert_called_once_with("TKCheckMaterial", [next_node])
