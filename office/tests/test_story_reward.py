from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import Mock

import numpy as np
from PIL import Image

DIST = Path(__file__).resolve().parents[1] / "dist"
sys.path.insert(0,str(DIST))
from mumu_story import BOOK, Pending, StoryUI, reward_book_badge


def map_frame(x=1130, y=136, badge=False):
    image = Image.new("RGB",(1280,720),(32,35,38))
    with Image.open(DIST / "mumu-resources" / "image" / BOOK["param"]["template"]) as book:
        image.paste(book,(x,y))
    if badge:
        image.paste((191,66,44),(x+47,y-9,x+55,y-1))
    return np.asarray(image)[:,:,::-1].copy()


@unittest.skipUnless((DIST/"mumu-resources"/"image"/BOOK["param"]["template"]).is_file(),
                     "optional local reward book template is not installed")
class RewardBadge(unittest.TestCase):
    def test_badge_follows_current_icon(self):
        for x,y in ((1130,136),(1153,151)):
            with self.subTest(x=x):
                self.assertIs(reward_book_badge(map_frame(x,y,True)),True)
                self.assertIs(reward_book_badge(map_frame(x,y)),False)

    def test_requires_current_unobscured_map_frame(self):
        frame = map_frame()
        self.assertIsNone(reward_book_badge(np.zeros_like(frame)))
        self.assertIsNone(reward_book_badge((frame*.55).astype(np.uint8)))
        self.assertIsNone(reward_book_badge(frame[:600]))
        # A later frame can already be a different page after Maa matched Book.
        current = Mock(stop=threading.Event())
        ui = StoryUI(current)
        ui.match = Mock(return_value="Book")
        ui.screen = Mock(side_effect=(frame,np.zeros_like(frame)))
        self.assertFalse(ui.no_reward_dot())

    def test_requires_two_clear_frames_and_treats_a_partial_badge_as_unknown(self):
        frame = map_frame(1153,151)
        uncertain = frame.copy()
        uncertain[144,1201:1206] = (60,65,130)
        self.assertIsNone(reward_book_badge(uncertain))
        ui = StoryUI(Mock(stop=threading.Event()))
        ui.match = Mock(return_value="Book")
        ui.screen = Mock(side_effect=(frame,frame.copy()))
        self.assertTrue(ui.no_reward_dot())


class RewardFlow(unittest.TestCase):
    def scenario(self, names, clear=True):
        ui = StoryUI(Mock())
        ui.source = Mock(side_effect=lambda key:{"source":key})
        ui.match = Mock(side_effect=names)
        ui.do = Mock(return_value=True)
        ui.no_reward_dot = Mock(return_value=clear)
        return ui

    def test_visited_panel_claimed_then_reconnected_and_checked_badge(self):
        ui = self.scenario(["Map","ClaimAll","Receipt","Panel","Reconnect","Map"])
        award = Mock()
        ui.reward("explore",award)
        award.assert_called_once_with()
        ui.no_reward_dot.assert_called_once_with()
        self.assertEqual(ui.match.call_args_list[-1].args[1],12000)
        self.assertNotIn("Reconnect",ui.match.call_args_list[-1].args[0])
        self.assertEqual(ui.do.call_count,5)

    def test_resume_after_map_or_inside_remaining_reward_list(self):
        for start in (["Reconnect","Map"], ["Panel","Map"], ["Map"]):
            with self.subTest(start=start):
                ui = self.scenario(start)
                award = Mock()
                ui.reward("explore",award,resume=True)
                award.assert_not_called()
                self.assertEqual(ui.do.call_count,len(start)-1)
                ui.no_reward_dot.assert_called_once_with()

    def test_disconnect_before_reward_receipt_preserves_uncertainty(self):
        ui = self.scenario(["Claim","Reconnect",None])
        award = Mock()
        with self.assertRaisesRegex(Pending,"发奖回执待核实"):
            ui.reward("explore",award,resume=True)
        self.assertEqual(list(ui.match.call_args.args[0]),["Receipt"])
        self.assertEqual(ui.match.call_args.args[1],12000)
        award.assert_not_called()
        self.assertEqual(ui.do.call_count,2)


if __name__ == "__main__":
    unittest.main()
