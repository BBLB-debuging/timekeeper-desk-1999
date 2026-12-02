from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"dist"))
import mumu_chapter as chapter


class ChapterFirstClear(unittest.TestCase):
    def fixture(self, snapshots):
        ui=Mock()
        ui.words.side_effect=snapshots
        ui.match.return_value=None
        ui.login_popup.return_value=None
        ui.tutorial.return_value=None
        ui.click_word.return_value=True
        ui.next_map.return_value=None
        ui.navigate.return_value=None
        ui.focused_mark.return_value="dim"
        ui.unverified=set()
        ui.selected_map_mark=None
        commission=Mock(stop=threading.Event())
        from contextlib import nullcontext
        commission.battle_playback.return_value=nullcontext()
        return ui,commission

    def test_final_lit_mark_proves_prerequisites_without_entering(self):
        ui,com=self.fixture([[("天堂使徒",[320,560,100,30])]])
        inspect=chapter.ChapterUI.next_map
        ui.next_map.side_effect=lambda words,confirmed: inspect(ui,words,confirmed)
        with patch.object(chapter,"ChapterUI",return_value=ui), patch.object(chapter,"rail_mark",return_value="lit"):
            self.assertTrue(chapter.run_chapter(com))
        self.assertEqual(com.chapter_progress["confirmedStages"],list(chapter.NAMES))
        self.assertEqual(com.chapter_progress["wins"],0)
        ui.click_word.assert_not_called()

    def test_title_uses_start_action_then_rereads_and_blocks_at_resource_prompt(self):
        ui,com=self.fixture([[],[("活性不足",[385,314,105,31])]])
        ui.match.side_effect=lambda mapping,*a: "ChapterLoginTitle" if "ChapterLoginTitle" in mapping else None
        com.resource.get_node_data.return_value={"recognition":"title","action":"game start"}
        with patch.object(chapter,"ChapterUI",return_value=ui):
            self.assertFalse(chapter.run_chapter(com))
        ui.do.assert_called_once_with("title","game start",delay=1600)
        self.assertEqual(com.chapter_progress["confirmedStages"],[])

    def test_fresh_victory_without_map_evidence_preserves_win_and_does_not_reenter(self):
        name="天堂使徒"
        cost=("−10",[900,614,46,31])
        detail=[(name,[801,110,201,80]),("开始行动",[1087,600,119,45]),cost]
        ui,com=self.fixture([[(name,[315,556,160,40])],detail,[("VICTORY",[800,109,112,50])],detail])
        ui.next_map.return_value=name
        with patch.object(chapter,"ChapterUI",return_value=ui):
            self.assertFalse(chapter.run_chapter(com))
        self.assertEqual(com.chapter_progress["wins"],1)
        self.assertEqual(com.chapter_progress["confirmedStages"],[])
        self.assertEqual(ui.do.call_count,1)

    def test_order_follows_client_prerequisites(self):
        self.assertEqual(chapter.NAMES[1:4],("胡椒博士","走向新世界","芝加哥营救"))
        self.assertEqual(chapter.NAMES[-3:],("暴雨眼","地下密道","天堂使徒"))
        self.assertEqual(sum(cost for _,cost in chapter.STAGES),102)

    def test_normal_chapter_star_accepts_orange_and_rejects_hard_red(self):
        box=[420,580,95,34]
        for color,expected in (((247,112,64),"lit"),((255,67,67),None)):
            with self.subTest(color=color), patch.object(chapter,"star_at",return_value=(.99,"lit",80,80)) as look:
                frame=chapter.np.zeros((720,1280,3),dtype=chapter.np.uint8)
                frame[:,:,:]=color[::-1]
                self.assertEqual(chapter.rail_mark(frame,box),expected)
                self.assertTrue(look.call_args.kwargs["advanced"])

    def test_uncertain_stage_or_replay_only_opens_details_for_inspection(self):
        name=chapter.NAMES[0]
        for marker, extra in ((None, []),("dim",[("行动复现",[1020,614,140,40])])):
            with self.subTest(marker=marker):
                detail=[(name,[801,110,201,80]),("开始行动",[1085,600,120,45]),("-8",[900,614,40,31]),*extra]
                ui,com=self.fixture([[(name,[310,560,140,32])],detail,[("活性不足",[580,300,120,30])]])
                ui.next_map.return_value=name
                ui.focused_mark.return_value=marker
                ui.source.side_effect=lambda key:key
                with patch.object(chapter,"ChapterUI",return_value=ui):
                    self.assertFalse(chapter.run_chapter(com))
                ui.do.assert_called_once_with("BackButton")
                self.assertIn(name,ui.unverified)
                self.assertEqual(com.chapter_progress["wins"],0)

    def test_map_dark_mark_is_specific_to_selected_title_if_focused_rail_is_hidden(self):
        name=chapter.NAMES[0]
        detail=[(name,[800,100,201,84]),("开始行动",[1085,600,120,45]),("-8",[900,614,40,31])]
        for map_name,allow_start in ((name,True),(chapter.NAMES[1],False)):
            with self.subTest(map_name=map_name):
                ui,com=self.fixture([[(name,[310,560,140,32])],detail,[("活性不足",[580,300,120,30])]])
                ui.next_map.return_value=name
                ui.focused_mark.return_value=None
                ui.selected_map_mark=(map_name,"dim")
                ui.source.side_effect=lambda key:key
                with patch.object(chapter,"ChapterUI",return_value=ui):
                    self.assertFalse(chapter.run_chapter(com))
                self.assertEqual(ui.do.call_args.args[0]=="BackButton",not allow_start)

    def test_promotional_story_label_outside_directory_cannot_open_chapter(self):
        ui=chapter.ChapterUI(Mock())
        ui.source=Mock(side_effect=lambda key:key)
        ui.match=Mock(return_value=None)
        ui.do=Mock()
        self.assertIsNone(ui.navigate([("进入故事",[952,300,185,48]),(chapter.CHAPTER,[71,199,156,32])]))
        ui.do.assert_not_called()
