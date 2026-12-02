import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, call

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "dist"))
from mumu_battle_speed import BattleSpeedGuard


class BattleSpeedTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not all((ROOT/"tests"/"fixtures"/("battle-speed-"+name+".png")).is_file()
                   for name in ("limbo","limbo-double","replay","rules")):
            raise unittest.SkipTest("optional local battle screenshots are not installed")
        def fixture(name):
            with Image.open(ROOT / "tests" / "fixtures" / f"battle-speed-{name}.png") as image:
                return image.convert("RGB")
        cls.single = fixture("limbo")
        cls.limbo_double = fixture("limbo-double")
        cls.double = fixture("replay")
        cls.rules = fixture("rules")

    def test_independent_game_frames_and_two_window_sizes(self):
        for frame, expected in ((self.single, "single"), (self.double, "double"), (self.rules, "unknown")):
            for size in ((1280, 720), (1600, 900)):
                bgr = np.asarray(frame.resize(size))[:, :, ::-1].copy()
                self.assertEqual(BattleSpeedGuard.observe(bgr), expected)
        no_hud = self.single.copy()
        no_hud.paste((0, 0, 0), (0, 0, 230, 105))
        self.assertEqual(BattleSpeedGuard.observe(no_hud), "unknown")

    def test_single_click_only_on_speed_and_readback_with_same_button_position(self):
        guard, tap = BattleSpeedGuard(clock=lambda:0), Mock()
        self.assertEqual(guard.step(self.single, tap), "single")
        self.assertEqual(guard.step(self.single, tap), "switched")
        self.assertEqual(guard.step(self.rules, tap), "unknown")
        self.assertEqual(guard.step(self.limbo_double, tap), "unknown")
        self.assertEqual(guard.step(self.limbo_double, tap), "double")
        self.assertEqual(guard.step(self.limbo_double, tap), "double")
        tap.assert_called_once_with(1042, 42)
        # A later confirmed battle can have its own speed setting.
        guard.step(self.single, tap)
        self.assertEqual(guard.step(self.single, tap), "switched")
        self.assertEqual(tap.call_count, 2)

    def test_ignored_click_requires_sustained_single_speed_and_retries_once(self):
        now, tap = 0, Mock()
        guard = BattleSpeedGuard(clock=lambda:now)
        guard.step(self.single, tap)
        guard.step(self.single, tap)
        now = 7
        guard.step(self.single, tap)
        guard.step(self.rules, tap)
        now = 9
        guard.step(self.single, tap)
        guard.step(self.single, tap)
        self.assertEqual(tap.call_count, 1)
        now = 14
        guard.step(self.single, tap)
        now = 100
        guard.step(self.single, tap)
        self.assertEqual(tap.call_args_list, [call(1042,42),call(1042,42)])

    def test_maa_poll_accepts_bgr_and_scaled_coordinates(self):
        guard, controller = BattleSpeedGuard(), Mock()
        job = controller.post_screencap.return_value.wait.return_value
        job.succeeded = True
        job.get.return_value = np.asarray(self.single.resize((1600,900)))[:, :, ::-1].copy()
        guard.poll(controller)
        guard.poll(controller)
        controller.post_click.assert_called_once_with(1302, 52)
