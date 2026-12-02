"""Regression tests for catalog traversal, uncertain settlements and daily ordering."""
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import Mock, patch
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
from mumu_daily import Commission
import mumu_story as story


def commission():
    result = Commission(None, None, threading.Event(), Mock(), None, None, None)
    result.home = Mock(return_value=(True, False))
    return result


class StoryJourney(unittest.TestCase):
    def test_gold_orange_and_red_star_groups_are_independently_classified(self):
        # Genuine star crops from the event and 13-20, composited into the
        # event's 18 安乐椅 layout. This does not simulate a real win.
        image_path = Path(story.__file__).parent / "mumu-resources/image/story-map-stars.png"
        if not image_path.is_file():
            self.skipTest("optional local star recognition template is not installed")
        with Image.open(image_path) as asset:
            sprites = asset.convert("RGB")
        for extra in ((), (1,), (2,), (1,2)):
            image = Image.new("RGB",(1075,605),(28,27,29))
            for i in range(3):
                tile = (3 if i == 1 else 4) if i in extra else i
                x = round(374 + i*40.5)
                for row, (sx,sy) in enumerate(((x,473),(x+18,463))):
                    rect = (tile*15,row*15,tile*15+15,row*15+15)
                    image.paste(sprites.crop(rect),(sx-7,sy-7))
            expected = tuple("lit" if i == 0 or i in extra else "dim" for i in range(3))
            self.assertEqual(story.read_marks(image,[374,580,80,30],18,"story"), expected)
        # An obscured, gray, or flat red area is never proof of an unplayed level.
        for color in ((79,81,78),(255,67,66),(3,3,3)):
            image = Image.new("RGB",(1075,605),color)
            self.assertIsNone(story.read_marks(image,[374,580,80,30],18,"story"))

    def ui(self, dark=()):
        ui = Mock()
        outstanding = set(dark)
        def inspect(mode, stage):
            groups = 3 if mode == "story" and stage in story.MULTIPLE else 1
            return tuple("dim" if (mode, stage, index) in outstanding else "lit" for index in range(groups))
        def play(mode, stage, index, before):
            before()
            outstanding.remove((mode, stage, index))
            return "scene" if mode == "story" and stage not in story.BATTLES else "victory"
        ui.inspect.side_effect = inspect
        ui.play.side_effect = play
        ui.after_win.return_value = True
        return ui

    def test_sparse_explore_order_modes_difficulties_and_reward_receipts(self):
        com = commission()
        items = (("story", 5, 1), ("story", 18, 2), ("story", 20, 0), ("explore", 13, 0))
        ui = self.ui(items)
        ui.reward.side_effect = lambda mode, confirmed: [confirmed() for _ in range(2 if mode == "story" else 1)]
        with patch.object(story, "StoryUI", return_value=ui):
            self.assertTrue(story.run_story(com))
        self.assertEqual([call.args[:3] for call in ui.play.call_args_list], list(items))
        visits = [n for (mode, n), _ in ui.inspect.call_args_list if mode == "explore"]
        self.assertEqual(list(dict.fromkeys(visits)), [1,5,6,7,9,13,14,15,16,18])
        self.assertEqual([call.args[0] for call in ui.reward.call_args_list], ["story","explore"])
        self.assertEqual([com.story_progress[key] for key in ("storyWins","exploreWins","storyScenes","rewards")], [2,1,1,3])

    def test_unknown_star_never_enters_or_claims(self):
        com, ui = commission(), self.ui()
        ui.inspect.side_effect = story.Pending("地图状态未核实。")
        with patch.object(story, "StoryUI", return_value=ui):
            self.assertFalse(story.run_story(com))
        ui.play.assert_not_called()
        ui.reward.assert_not_called()
        self.assertEqual(com.emit.call_args.kwargs["phaseState"], "unverified")

    def test_repositions_low_contrast_label_twice_without_playing(self):
        ui=story.StoryUI(commission())
        ui.names=Mock(return_value={9:[745,578,143,34]})
        ui.screen=Mock()
        ui.pan_rail=Mock(return_value=True)
        with patch.object(story,"read_marks",side_effect=[None,None,("dim",),("dim",)]):
            self.assertEqual(ui.inspect("explore",9),("dim",))
        self.assertEqual(ui.pan_rail.call_count,2)
        ui.pan_rail.reset_mock()
        with patch.object(story,"read_marks",return_value=None), self.assertRaises(story.Pending):
            ui.inspect("explore",9)
        self.assertEqual(ui.pan_rail.call_count,2)

    def test_exploration_only_with_mixed_existing_and_new_wins(self):
        com, ui = commission(), self.ui((("explore",13,0),("explore",18,0),("story",5,0)))
        with patch.object(story,"StoryUI",return_value=ui):
            self.assertTrue(story.run_exploration(com))
        ui.select.assert_called_once_with("explore")
        self.assertEqual([c.args[:3] for c in ui.play.call_args_list],[("explore",13,0),("explore",18,0)])
        self.assertEqual(com.story_progress["confirmedExplorationStages"],list(story.BATTLES))
        self.assertEqual(com.story_progress["exploreWins"],2)
        self.assertTrue(com.story_progress["rewardsChecked"])
        self.assertEqual(com.current_phase,"exploration")

    def test_exploration_dispatch_uses_only_signed_in_session(self):
        game="com.shenlan.m.reverse1999/com.shenlan.m.reverse1999.GamePlayerActivity"
        sdk="com.shenlan.m.reverse1999/com.ssgame.mobile.shenlan.ui.activity.AccountControllerActivity"
        for foreground, credentials, eligible in [(game,{},True),(sdk,{},False),(game,{"account":"sample"},False)]:
            with self.subTest(eligible=eligible,screen=foreground):
                com=commission()
                com.free_analysis=com.wilderness=com.task_awards=com.exit_game=Mock()
                with patch("mumu_daily.foreground",return_value=foreground), patch("mumu_daily.authenticate") as login, \
                        patch.object(story,"run_exploration",return_value=True) as explore:
                    com.run({"mode":"exploration","candy":False},credentials,None,Mock(),Mock())
                self.assertEqual(explore.call_count,int(eligible))
                login.assert_not_called()
                com.exit_game.assert_not_called()
                self.assertEqual(com.emit.call_args.kwargs["state"],"done" if eligible else "blocked")

    def test_enter_resumes_from_activity_landing_without_home_navigation(self):
        com=commission()
        com.resource=Mock()
        com.resource.get_node_data.return_value={"recognition":"home", "action":"open event"}
        ui=story.StoryUI(com)
        ui.mode=Mock(return_value="explore")
        ui.match=Mock(side_effect=[None,"Named"])
        ui.do=Mock(return_value=True)
        ui.enter()
        self.assertEqual(ui.do.call_count,1)
        self.assertIn("亚特兰蒂斯谋杀案",str(ui.do.call_args.args[0]))

    def test_exploration_preserves_prior_marks_and_stops_on_uncertain_stage(self):
        com,ui=commission(),self.ui()
        ui.inspect.side_effect=[("lit",),(None,)]
        with patch.object(story,"StoryUI",return_value=ui):
            self.assertFalse(story.run_exploration(com))
        self.assertEqual(com.story_progress["confirmedExplorationStages"],[1])
        self.assertFalse(com.story_progress["rewardsChecked"])
        ui.reward.assert_not_called()
        ui.play.assert_not_called()

    def test_exploration_result_review_checks_victory_then_map_without_entering_battle(self):
        for dark, expected in [((), True), ((("explore",5,0),), False)]:
            with self.subTest(dark=dark):
                com,ui=commission(),self.ui(dark)
                with patch.object(story,"StoryUI",return_value=ui):
                    self.assertEqual(story.run_exploration(com,18),expected)
                ui.settled_exploration.assert_called_once_with(18)
                ui.enter.assert_not_called()
                ui.play.assert_not_called()
                self.assertEqual(com.story_progress["recoveredVictoryStage"],18)
                self.assertEqual(com.story_progress["exploreWins"],0)
                self.assertEqual(ui.reward.call_count,int(expected))

    def test_mismatched_result_does_not_click_or_count(self):
        com,ui=commission(),self.ui()
        ui.settled_exploration.side_effect=story.Pending("结算不匹配")
        with patch.object(story,"StoryUI",return_value=ui):
            self.assertFalse(story.run_exploration(com,18))
        ui.do.assert_not_called()
        ui.play.assert_not_called()
        self.assertNotIn("recoveredVictoryStage",com.story_progress)

    def test_reward_only_checkpoint_keeps_receipt_without_another_entry(self):
        com,ui=commission(),self.ui()
        with patch.object(story,"StoryUI",return_value=ui):
            self.assertTrue(story.run_exploration(com,18,True,1))
        self.assertEqual(ui.reward.call_args.kwargs,{"resume":True})
        ui.select.assert_not_called()
        ui.inspect.assert_not_called()
        ui.play.assert_not_called()
        self.assertEqual(com.story_progress["rewards"],1)
        self.assertTrue(com.story_progress["rewardsChecked"])

    def test_boss_intro_after_formation_waits_without_extra_input(self):
        ui=story.StoryUI(commission())
        ui.map_target=ui.source=Mock(return_value={"type":"DirectHit"})
        ui.do=Mock(return_value=True)
        ui.c.stop.wait=Mock(return_value=False)
        ui.match=Mock(side_effect=["Detail",None,"Team",None,"Battle"])
        ui._wait_for_outcome=Mock(return_value="victory")
        before=Mock()
        self.assertEqual(ui.play("explore",18,0,before),"victory")
        before.assert_called_once()
        self.assertEqual(ui.do.call_count,3)  # map target, free action, formation
        ui.c.stop.wait.assert_called_once_with(.35)
        ui._wait_for_outcome.assert_called_once()

    def test_do_not_retry_or_lose_win_when_returning_to_map_fails(self):
        com, ui = commission(), self.ui([("story",18,1)])
        ui.after_win.return_value = False
        with patch.object(story, "StoryUI", return_value=ui):
            self.assertFalse(story.run_story(com))
        self.assertEqual(com.receipt()["storyProgress"]["storyWins"], 1)
        self.assertIn("18 安乐椅",com.receipt()["storyProgress"]["lastStage"])
        self.assertEqual(ui.play.call_count, 1)
        ui.reward.assert_not_called()
        com.home.assert_not_called()

    def test_dim_mark_after_unconfirmed_scene_does_not_count_or_replay(self):
        com, ui = commission(), self.ui([("story", 2, 0)])
        ui.play.side_effect = lambda *args: "scene"
        with patch.object(story, "StoryUI", return_value=ui):
            self.assertFalse(story.run_story(com))
        self.assertEqual(com.receipt()["storyProgress"]["storyScenes"], 0)
        self.assertEqual(ui.play.call_count, 1)

    def test_completed_map_confirms_both_reward_panels_and_zero_new_wins(self):
        com, ui = commission(), self.ui()
        with patch.object(story, "StoryUI", return_value=ui):
            self.assertTrue(story.run_story(com))
        self.assertEqual(ui.play.call_count, 0)
        self.assertEqual(ui.reward.call_count, 2)
        self.assertEqual(com.receipt()["storyProgress"]["rewards"], 0)

    def test_story_after_login_blocks_later_spending_before_safe_return(self):
        for enabled in (False,True):
            com = commission()
            steps = []
            com.free_analysis = Mock(side_effect=lambda *a: steps.append("free"))
            com.rotate_materials = com.wilderness = com.task_awards = com.jukebox = com.mailbox = Mock()
            com.revelry = com.dream_weekly = Mock()
            com.exit_game = Mock()
            def stop_here(job):
                self.assertEqual(job.current_phase, "login")
                self.assertEqual(steps, ["login"])
                job.phase("storyProgress","unverified","入场未核实。")
                return False
            with patch("mumu_daily.authenticate",side_effect=lambda *a,**kw:steps.append("login")), patch.object(story,"run_story",side_effect=stop_here) as launch:
                com.run({"mode":"daily","target":{"kind":"story"},"storyProgress":enabled}, {}, None, Mock(), Mock())
            self.assertEqual(steps, ["login"] if enabled else ["login","free"])
            self.assertEqual(launch.call_count,int(enabled))
            self.assertEqual(com.exit_game.call_count,int(not enabled))


if __name__ == "__main__":
    unittest.main()
