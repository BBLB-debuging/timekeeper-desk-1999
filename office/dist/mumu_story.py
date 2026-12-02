"""Advance the visible CN 4.1 chapter using its actual stage list and first-clear marks."""
from functools import lru_cache
from pathlib import Path
import re
import time

import numpy as np
from PIL import Image

from mumu_dialogue import Dialogue
from mumu_limbo import LimboUI, both, text_node


# CN episode tables at cc117ec96d602dd7113e346026bda457ba881a94:
# 41101 story, 41301 surprise, 41401 arduous and 41201 exploration.
TITLES = ("", "第一发现人", "鞋印的研究", "家庭教师的证词", "壁炉的秘密", "谁在那儿？",
          "理念不和", "运河边", "意外线索", "河底两万里", "夜间狩猎", "苏格兰场马拉松",
          "雷蒙内尔的猎犬", "遗嘱", "世俗义务", "码头小分队", "夜间对白", "黑森林童话",
          "安乐椅", "最后的推理", "“公主”复仇记")
BATTLES = (1, 5, 6, 7, 9, 13, 14, 15, 16, 18)
MULTIPLE = (5, 13, 18)
DIFFICULTIES = ("故事", "意外", "艰难")
MODES = {"story": "故事", "explore": "探索"}
EVENT = text_node("红鲱鱼推理爱好社", [995, 12, 264, 50])
MODE_ROI = [0, 78, 207, 77]
SWITCH = {"story": text_node("^探索模式$", MODE_ROI), "explore": text_node("^故事模式$", MODE_ROI)}
BOOK = {"type": "TemplateMatch", "param": {"template": "story-reward-book.png",
        "roi": [1100, 110, 112, 100], "threshold": 0.92}}
# Giving the OCR detector the number row as context keeps "第一发现人" in one
# box on the live exploration rail. Names still have to match the stage table.
TITLES_ROI = [0, 550, 1280, 100]


def episode_number(text):
    found=re.fullmatch(r"\s*([0-9]{1,2})[^0-9]{0,3}\s*",text)
    return int(found[1]) if found else None
BLOCKER = text_node("活性不足|补充活性|恢复活性|显影罐不足|解锁关卡|尚未解锁|尚未开放|"
                    "(?:消耗|使用|购买).{0,6}[纯粹]雨滴|[纯粹]雨滴.{0,5}(?:不足|购买|恢复)",
                    [180, 85, 1030, 556])


class Pending(Exception):
    """A visible condition could not be confirmed; leave the game where it is."""


@lru_cache(maxsize=1)
def reward_book_template():
    path = Path(__file__).resolve().parent / "mumu-resources" / "image" / BOOK["param"]["template"]
    with Image.open(path) as image:
        pixels = np.asarray(image.convert("L"), dtype=np.float32)
    centered = pixels - pixels.mean()
    return pixels, centered / np.linalg.norm(centered)


def reward_book_badge(frame):
    """Return True for a red badge, False for a clear book, None for an unknown frame."""
    if frame is None or frame.ndim != 3 or frame.shape[2] < 3:
        return None
    height,width = frame.shape[:2]
    if height < 1 or abs(width/height - 16/9) > .016:
        return None
    image = Image.fromarray(frame[:,:,:3][:,:,::-1]).resize((1280,720),Image.Resampling.BILINEAR)
    left,top,w,h = BOOK["param"]["roi"]
    gray = np.asarray(image.crop((left,top,left+w,top+h)).convert("L"), dtype=np.float32)
    reference,normalized = reward_book_template()
    windows = np.lib.stride_tricks.sliding_window_view(gray,reference.shape)
    sums = windows.sum(axis=(-2,-1))
    variance = np.einsum("xyij,xyij->xy",windows,windows) - sums**2/reference.size
    scores = np.einsum("xyij,ij->xy",windows,normalized) / np.sqrt(np.maximum(variance,1))
    y,x = np.unravel_index(scores.argmax(),scores.shape)
    if scores[y,x] < BOOK["param"]["threshold"] or np.abs(windows[y,x]-reference).mean() > 22:
        return None
    x,y = left+int(x),top+int(y)
    # The observed square spans x+47..54 and y-9..-2 relative to the book
    # texture. Anchor the surrounding patch to its match in this same frame.
    patch = np.asarray(image.crop((x+44,y-12,x+58,y)),dtype=int)
    r,g,b = patch.transpose(2,0,1)
    red = (r>150) & (r-g>65) & (r-b>65)
    if np.count_nonzero(red) >= 7:
        return True
    if np.count_nonzero((r>105) & (r-g>42) & (r-b>42)) >= 3:
        return None
    return False


def clean_title(value):
    return re.sub(r'[\s“”"「」『』?？]', '', value)


def title_rec(stage, roi):
    # The handwritten quotes and final question mark are separate OCR boxes on some sizes.
    words = [re.escape(c) for c in clean_title(TITLES[stage])]
    punctuation = r'[\s“”"「」『』?？]*'
    return text_node('^' + punctuation + punctuation.join(words) + punctuation + '$', roi)


def catalog(mode):
    return range(1, 21) if mode == "story" else BATTLES


@lru_cache(maxsize=2)
def star_templates(upper):
    path = Path(__file__).resolve().parent / "mumu-resources" / "image" / "story-map-stars.png"
    with Image.open(path) as img:
        data = np.array(img.convert("L"), dtype=float)
    refs = []
    for tile in np.hsplit(np.vsplit(data, 2)[int(upper)], 5):
        centered = tile - tile.mean()
        refs.append(centered / np.linalg.norm(centered))
    return refs


@lru_cache(maxsize=2)
def dark_star_masks(upper):
    path = Path(__file__).resolve().parent / "mumu-resources" / "image" / "story-map-stars.png"
    with Image.open(path) as image:
        row = np.asarray(image.convert("RGB"), dtype=int)[15*int(upper):15*(int(upper)+1)]
    return [np.max(np.abs(row[:,i*15:(i+1)*15] - (79,81,78)), axis=2) <= 8 for i in (1,2)]


def star_at(rgb, x, y, tolerance=5, *, upper=False, advanced=False):
    """Match star silhouette *and* center color. A missing mark never means unplayed."""
    x, y = round(x), round(y)
    margin = tolerance + 7
    area = rgb[y-margin:y+margin+1, x-margin:x+margin+1]
    if area.shape != (2*margin+1, 2*margin+1, 3):
        return None
    gray = np.asarray(Image.fromarray(area).convert("L"), dtype=float)
    windows = np.lib.stride_tricks.sliding_window_view(gray, (15, 15))
    samples = windows - windows.mean(axis=(-2, -1), keepdims=True)
    norms = np.sqrt((samples ** 2).sum(axis=(-2, -1)))
    centers = area[7:-7, 7:-7].astype(float)
    candidates = []
    # Gold and the unlit silhouettes come from the event map. Orange/red
    # reference silhouettes and observed center pigments come from the
    # supplied 13-20 map, where all three difficulty groups are lit.
    colors = ((241, 177, 90), (79, 81, 78), (79, 81, 78), (245, 112, 64), (255, 67, 66))
    labels = ("lit", "dim", "dim", "lit", "lit")
    for i, (ref, color, label) in enumerate(zip(star_templates(upper), colors, labels)):
        if i >= 3 and not advanced:
            continue
        scores = (samples * ref).sum(axis=(-2, -1)) / np.maximum(norms, 1)
        matches = np.abs(centers - color).max(axis=-1) < (27 if label == "lit" else 13)
        if i == 0 and advanced:
            # The other two difficulty sprites and the exploration sprite use
            # different lit pigments. Require the same silhouette and a luminous,
            # strongly saturated red/orange core at the expected star location.
            r, g, b = centers.transpose(2, 0, 1)
            matches |= (r >= 179) & (r-g >= 43) & (r-b >= 68)
        scores = np.where(matches & (norms > 35), scores, -1)
        index = np.unravel_index(np.argmax(scores), scores.shape)
        if scores[index] >= .76:
            candidates.append((float(scores[index]), label, x-tolerance+index[1], y-tolerance+index[0]))
    if candidates:
        return max(candidates) if len({c[1] for c in candidates}) == 1 else None
    if advanced:
        # On a textured wall or foliage, luminance correlation may instead
        # follow the scenery. Compare the neutral ink silhouette of the whole
        # unlit sprite, including empty corners. Both stars still have to be
        # independently located at the expected separation on two frames.
        difference = np.max(np.abs(area.astype(int) - (79,81,78)),axis=2)
        for tint in (3,8):
            ink = difference <= tint
            patches = np.lib.stride_tricks.sliding_window_view(ink,(15,15))
            counts = patches.sum((-2,-1))
            for mask in dark_star_masks(upper):
                overlap = (patches & mask).sum((-2,-1))
                similarity = 2*overlap / (counts + mask.sum())
                similarity = np.where(ink[7:-7,7:-7],similarity,0)
                iy,ix = np.unravel_index(np.argmax(similarity),similarity.shape)
                if similarity[iy,ix] >= .80:
                    candidates.append((float(similarity[iy,ix]), "dim", x-tolerance+ix, y-tolerance+iy))
    return max(candidates) if candidates else None


def read_marks(image, box, stage, mode):
    """The map is scaled to the supplied reference. The text anchor is in Maa's 1280 space."""
    if not isinstance(image, Image.Image):
        if image is None or image.ndim != 3 or image.shape[2] < 3:
            return None
        image = Image.fromarray(image[:, :, 2::-1])
    if abs(image.width/image.height - 16/9) > .016:
        return None
    rgb = np.asarray(image.convert("RGB").resize((1075, 605), Image.Resampling.BILINEAR))
    title_left = box[0] * 1075 / 1280
    # The slash and two-digit stage number precede the first star. Stage 01 may use a narrower glyph.
    first = star_at(rgb, title_left + 60, 473, tolerance=9, advanced=mode == "explore")
    if not first:
        return None
    _, _, base_x, base_y = first
    groups = 3 if mode == "story" and stage in MULTIPLE else 1
    solo = mode == "story" and stage not in BATTLES
    marks = []
    for i in range(groups):
        x = base_x + i * 40.5
        advanced = i > 0 or mode == "explore"
        low = first if i == 0 else star_at(rgb, x, base_y, advanced=advanced)
        high = None if solo else star_at(rgb, x + 18, base_y - 10, upper=True, advanced=advanced)
        if low and low[1] == "lit" or high and high[1] == "lit":
            marks.append("lit")
        elif low and (solo or high):
            marks.append("dim")
        else:
            marks.append(None)
    return tuple(marks)


class StoryUI(LimboUI):
    def screen(self):
        job = self.c.tasker.controller.post_screencap().wait()
        return job.get() if job.succeeded else None

    def mode(self, timeout=1400):
        return self.match({mode: both(button, EVENT) for mode, button in SWITCH.items()}, timeout)

    def home_entry(self):
        # The event title and Enter-the-Show button are distinct hit areas.
        # Both are visible on the same home screen. Target the recognized title.
        title = text_node("亚特兰蒂斯谋杀案", [908,158,289,103])
        return both(title, self.source("EnterTheActivityMain"), self.source("AP_NavCurrentEntry"))

    def outfit_preview(self):
        return both(text_node("神秘术特效", [31,139,244,236]),
                    text_node("战斗入场效果", [35,386,235,81]),
                    text_node("洛伦兹蝴蝶", [1027,391,221,104]))

    def exploration_zero_cost(self):
        # On the CN exploration button the currency icon and a white "-0"
        # occupy separate boxes. Full line detection drops the small minus.
        return text_node(r"^[-−－—–一]\s*[0OoＯ]$", [914,638,67,37], True)

    def event_detail_code(self, title_box, stage=None):
        # The camera anchors the title to each stage's room, not to a fixed
        # screen column. ADRM may be a separate box or joined to the number.
        number = rf"0?{stage}" if stage is not None else r"\d{1,2}"
        roi=[25,34,1220,452]
        if title_box is not None:
            x,y,w,h=map(int,title_box)
            left=max(0,x-112)
            right=min(1280,x+w+136)
            top=max(0,y-123)
            bottom=min(720,y+max(12,h//3))
            roi=[left,top,right-left,bottom-top]
        # The stars just after the large digits can be read as decorations or 米.
        numeral = rf"{number}[\s*＋+米✦✧]*$"
        joined = text_node(rf"^ADRM[\s.·－-]*{numeral}", roi)
        split = both(text_node(r"^ADRM[\s.·－-]*$",roi), text_node(rf"^{numeral}",roi))
        return {"type":"Or","param":{"any_of":[{"recognition":joined},{"recognition":split}]}}

    def detail_title(self, pattern):
        return {"type":"Or","param":{"any_of":[{"recognition":text_node(pattern,roi)}
                for roi in ([190,35,1080,420],[42,35,1190,420])]}}

    def exploration_identity(self, stage):
        title=self.detail_title(title_rec(stage,TITLES_ROI)["param"]["expected"])
        return {"type":"Or","param":{"any_of":[{"recognition":title},{"recognition":self.event_detail_code(None,stage)}]}}

    def enter(self):
        home_entry = self.home_entry()
        present = self.match({"Home":home_entry, "Preview":self.outfit_preview(),
                              **{key:both(button, EVENT) for key,button in SWITCH.items()}}, 1500)
        if present in MODES:
            return
        if present == "Preview":
            # The bottom-left triangle leaves this confirmed five-second
            # cosmetic preview. The neighbouring circular arrow replays it.
            back = {"type":"Click","param":{"target":[104,662,14,21]}}
            if not self.do(self.outfit_preview(), back, delay=1400):
                raise Pending("外观预览已变化，尚未确认返回活动入口。")
            present = self.match({"Home":home_entry}, 4000)
        was_home = present == "Home"
        if was_home and not self.do(home_entry, delay=3000):
            raise Pending("点击当期活动入口时主页已变化。")
        if was_home and self.mode(2000):
            return
        chapter = self.source("AP_NavStoryEnter")
        fingerprint = text_node("红鲱鱼推理爱好社|亚特兰蒂斯谋杀案|谎言打捞起一座蔚蓝的坟墓")
        candidates = {"Named":both(chapter, fingerprint)}
        if was_home:
            candidates["EventHub"] = both(chapter, self.source("FlagInActivityMain"))
        matched = self.match(candidates, 4000)
        opened = bool(matched) and self.do(candidates[matched], delay=2500)
        if opened and self.mode(4800):
            return
        names = "|".join(title_rec(n, TITLES_ROI)["param"]["expected"] for n in catalog("story"))
        detail = both(self.source("BackButton"), self.source("AP_StartAction"),
                      self.detail_title(names))
        if not opened and not was_home:
            # The event code and stage number on the detail page are two
            # independent labels, even when the game draws them side by side.
            if not self.match({"DetailTitle":self.detail_title(names)},900):
                raise Pending("未核实当期活动入口或详情关名。")
            detail = both(detail, self.event_detail_code(self.result("DetailTitle").box))
        if not self.do(detail) or not self.mode(4500):
            raise Pending("未核实《亚特兰蒂斯谋杀案》的地图或活动剧情入口。")

    def select(self, mode):
        actual = self.mode()
        if actual == mode:
            return
        if not actual or not self.do(both(SWITCH[actual], EVENT), delay=1000) or self.mode(6000) != mode:
            raise Pending(f"{MODES[mode]}模式尚未开放或地图标记未核实。")

    def names(self, mode):
        rec = text_node(".+", TITLES_ROI)
        if self.mode() != mode or not self.match({"Titles": rec}):
            return {}
        lookup = {clean_title(TITLES[n]): n for n in catalog(mode)}
        detected = self.result("Titles").filtered_results
        labels={lookup[clean_title(r.text)]:list(r.box) for r in detected
                if r.score>=.88 and clean_title(r.text) in lookup}
        if mode=="explore":
            # Short art titles can be misread (e.g. 遗瞩). The numbered row
            # and the Chinese label immediately underneath identify that node.
            if self.match({"NumberedRail":text_node(".+",[0,552,1280,79])},700):
                detected=self.result("NumberedRail").filtered_results
            for num in detected:
                stage=episode_number(num.text)
                if stage not in BATTLES or num.score<.86 or not 546<=num.box[1]<578:
                    continue
                candidates=[r for r in detected if r.score>=.66 and 575<=r.box[1]<603 and
                            abs(num.box[0]-r.box[0])<=16 and re.search(r"[\u3400-\u9fff]",r.text)]
                if len(candidates)==1:
                    labels.setdefault(stage,list(candidates[0].box))
        return labels

    def map_target(self, mode, stage):
        exact=title_rec(stage,TITLES_ROI)
        if mode!="explore":
            return exact
        box=self.names(mode).get(stage)
        if not box:
            raise Pending("目标探索关卡的位置已变化。")
        x,y,w,h=map(int,box)
        left=max(0,x-17)
        # Restrict the numbered hit and its title to this one rail item. Use
        # the lower label's hit box so recognition never clicks a neighbour.
        width=min(1280-left,max(100,w+36))
        number=text_node(rf"^0?{stage}[^0-9]{{0,3}}$",[left,535,width,98])
        label=text_node("[\u3400-\u9fff]+",[left,max(574,y-3),width,min(44,h+9)])
        return {"type":"Or","param":{"any_of":[{"recognition":exact},{"recognition":both(label,number)}]}}

    def inspect(self, mode, stage):
        prior = None
        repeated = 0
        alternate_positions = None
        for _ in range(22):
            visible = self.names(mode)
            if not visible:
                raise Pending("关卡名称与本期地图未能同时核实。")
            box = visible.get(stage)
            if box:
                first = read_marks(self.screen(), box, stage, mode)
                if first and None not in first:
                    if self.c.stop.wait(.24):
                        raise InterruptedError
                    if first == read_marks(self.screen(), box, stage, mode):
                        return first
                if 132 < box[0] < 1000:
                    center = box[0] + box[2]//2
                    if alternate_positions is None:
                        alternate_positions=sorted((350,675,940),key=lambda x:abs(x-center),reverse=True)[:2]
                    if not alternate_positions:
                        raise Pending("已在多个地图位置核对同一关卡，亮星和暗星仍未能连续确认。")
                    shift=max(-395,min(395,alternate_positions.pop(0)-center))
                    if not self.pan_rail(mode,shift):
                        break
                    prior=None
                    continue
            signature = tuple(sorted((k, b[0]//12) for k,b in visible.items()))
            repeated = repeated+1 if signature == prior else 0
            if repeated >= 2:
                raise Pending("地图已到可见边界，目标关或解锁状态仍待核实。")
            prior = signature
            # Swipe forward if the target lies to the right. Nudge cropped edge labels into view.
            forward = box[0] >= 1000 if box else stage >= max(visible)
            if not self.pan_rail(mode,-383 if forward else 383):
                break
        raise Pending("翻页后仍未确认目标关卡。")

    def pan_rail(self, mode, distance):
        start = 640 - distance//2
        swipe = {"type":"Swipe","param":{"begin":[start,586,4,4],"end":[start+distance,586,4,4],"duration":640}}
        return self.do(both(SWITCH[mode],EVENT),swipe,delay=850)

    def select_difficulty(self, stage, index, identity):
        wanted = DIFFICULTIES[index]
        choices = {d:text_node(f"^{d}$", [1028, 565, 78, 44], True) for d in DIFFICULTIES}
        for _ in range(3):
            found = self.match(choices, 1300)
            if found == wanted:
                return choices[found]
            if not found:
                break
            x = 1211 if DIFFICULTIES.index(found) < index else 912
            if not self.do(both(choices[found], identity), {"type":"Click","param":{"target":[x,584,3,3]}}):
                break
        raise Pending(f"详情中的{wanted}难度尚未核实。")

    def play(self, mode, stage, index, before_entry):
        is_scene = mode == "story" and stage not in BATTLES
        anchor = self.map_target(mode,stage)
        if not self.do(both(anchor, SWITCH[mode], EVENT), delay=750):
            raise Pending("进入所选关卡详情前地图状态已变化。")
        identity = (self.exploration_identity(stage) if mode == "explore" else
                    self.detail_title(title_rec(stage,TITLES_ROI)["param"]["expected"]))
        start = self.source("AP_StartAction")
        dialogue = Dialogue(self)
        continuation = both(text_node("^继续剧情$", [810,510,464,195]), identity)
        story_only = is_scene
        followed_story = False
        if not self.match({"Detail":identity}, 4500):
            if not is_scene or not self.match(dialogue.probes(), 800):
                raise Pending("未核实详情页的目标关名。")
        elif not is_scene and mode == "story" and self.match({"Continuation":continuation}, 600):
            if stage in MULTIPLE:
                difficulty = self.select_difficulty(stage, index, identity)
                continuation = both(continuation, difficulty)
            if not self.do(continuation):
                raise Pending("目标难度的继续剧情入口未核实。")
            followed_story = story_only = True
        elif is_scene:
            scene_start = text_node("^开始行动$|^进入剧情$|^开始阅读$", [810, 510, 464, 195])
            if not self.do(both(scene_start, identity)):
                raise Pending("纯剧情关没有出现阅读入口。")
        else:
            if self.match({"Locked":BLOCKER,"LockedAction":self.source("AP_UnlockStage")}, 350):
                raise Pending("关卡尚未解锁或需要补充资源。")
            checks = [start, identity]
            if mode == "story" and stage in MULTIPLE:
                checks.append(self.select_difficulty(stage, index, identity))
            price = (12, 15, 20)[index] if mode == "story" else 0
            if mode == "explore":
                checks.extend([self.exploration_zero_cost(),text_node("^危机$",[966,558,219,64])])
            else:
                checks.append(text_node(rf"^[-−－]\s*{price}$", [866,605,168,89]))
            if price:
                balance = text_node(r"^\d{1,4}$", [1125, 13, 93, 50])
                if not self.match({"Balance":balance}) or len(self.result("Balance").filtered_results) != 1:
                    raise Pending("详情未读到当前活性。")
                if int(self.result("Balance").filtered_results[0].text) < price:
                    raise Pending(f"当前活性不足 {price}，未开始本关。")
            before_entry()
            if not self.do(both(*checks), delay=750):
                raise Pending(f"关名、开始行动和单次消耗 {price} 未能同时核实。")
        victory = text_node(r"胜\s*利", [678, 10, 473, 240])
        defeat = self.source("AP_CombatDefeat")
        formation = both(start, self.source("TeamlistOff"))
        awaiting_start = not story_only
        intro_until = 0
        with self.c.battle_playback():
            for _ in range(180):
                choices = {"Block":BLOCKER,"Victory":victory,
                           "Defeat":defeat,"Map":both(SWITCH[mode], EVENT)}
                if not story_only:
                    choices["Battle"] = text_node("敌我情报", [0, 34, 220, 82])
                    if awaiting_start:
                        choices["Team"] = formation
                choices.update(dialogue.probes())
                state = self.match(choices, 11000)
                if state == "Team":
                    awaiting_start = False
                    if not self.do(formation):
                        break
                    intro_until = time.monotonic() + 90
                    self.c.phase(self.c.current_phase, "running",
                                 f"{MODES[mode]} {stage:02d} {TITLES[stage]} 已确认编队并提交开战。")
                elif state == "Battle":
                    self.c.phase(self.c.current_phase, "running",
                                 f"{MODES[mode]} {stage:02d} {TITLES[stage]} 已进入战斗，正在等待胜负结算。")
                    return self._wait_for_outcome(None, False, {"Victory":victory,"Defeat":defeat})
                elif state == "Victory" and not story_only:
                    return "victory"
                elif state == "Defeat":
                    return "defeat"
                elif state == "Map" and story_only:
                    return "continued" if followed_story else "scene"
                elif state in dialogue.probes() and dialogue.act(state):
                    continue
                elif state == "Block":
                    raise Pending("游戏显示需要补充资源、解锁或购买，已停止。")
                elif time.monotonic() < intro_until and not self.c.stop.wait(.35):
                    continue
                else:
                    break
        raise Pending("关卡入场后的剧情、战斗或结算画面尚未核实。")

    def after_win(self, mode, stage):
        victory = text_node(r"胜\s*利", [678, 10, 473, 240])
        dialogue = Dialogue(self)
        choices = {"Map":both(SWITCH[mode], EVENT), "Victory":victory,
                   "Continuation":both(text_node("^继续剧情$",[810,510,464,195]),
                                       title_rec(stage,[190,35,1080,420]))}
        for _ in range(180):
            state = self.match({**choices, **dialogue.probes()}, 8000)
            if state == "Map":
                return True
            if not state:
                return False
            if state in dialogue.probes():
                if not dialogue.act(state):
                    return False
            elif not self.do(choices[state], delay=900):
                return False
        return False

    def settled_exploration(self, stage):
        """Only dismiss an identified result from the requested ADRM battle."""
        receipt = both(text_node(r"战斗\s*胜利", [650,35,506,194]),
                       text_node("ADRM", [660,211,140,118]),
                       text_node(rf"^[/／]?\s*0?{stage}$", [700,214,127,105]),
                       title_rec(stage,[785,214,446,113]),
                       text_node("击败全部敌人|回合内胜利", [645,326,415,139]))
        if not self.match({"PriorVictory":receipt},2800):
            raise Pending("当前画面尚未核实为同一关卡的战斗胜利结算。")
        return receipt

    def reward_panel(self):
        # CN activity113_task descriptions for activity 14102 anchor this list.
        task_desc = text_node(r"ADRM\s*[-－]\s*(?:0[15679]|1[34568])|在(?:故事|探索)模式中.{0,9}完成|"
                              "完成案件|红鲱鱼推理爱好社.{0,7}消耗", [343,55,929,648])
        return both(self.source("BackButton"), task_desc)

    def reward_reconnect(self):
        return both(text_node("^确认$", [735,386,142,72]),
                    text_node(r"^失去连接[，,]\s*确认重新连接[？?]$", [413,263,451,107]),
                    text_node("^提示$", [557,166,165,78]),
                    text_node("^取消$", [421,386,118,72]))

    def reward(self, mode, on_award, resume=False):
        panel = self.reward_panel()
        buttons = {"ClaimAll":both(text_node("^一键领取$|^全部领取$"), panel),
                   "Claim":both(text_node("^领取$|^领取奖励$", [670, 70, 602, 620]), panel)}
        # On the original run the exact reconnect notice appeared immediately
        # after leaving the claimed panel. A resume can begin on either page.
        reconnect = self.reward_reconnect()
        book = both(BOOK, SWITCH[mode], EVENT)
        award = self.source("ObtainedAwards")
        choices = {**buttons, "Panel":panel, "Map":book, "Reconnect":reconnect}
        can_finish = resume
        reconnected = False
        waiting_for_award = False
        reopened = False
        timeout = 7500
        for _ in range(38):
            states = {"Receipt":award, "Reconnect":reconnect} if waiting_for_award else choices
            if reconnected:
                states = {key:value for key,value in states.items() if key != "Reconnect"}
            state = self.match(states, timeout)
            timeout = 7500
            if state == "Reconnect":
                if not self.do(reconnect, delay=550):
                    raise Pending("奖励册的网络重连尚未恢复。")
                reconnected = True
                timeout = 12000
            elif waiting_for_award:
                if state != "Receipt":
                    raise Pending("已点活动任务领取，游戏发奖回执待核实。")
                on_award()
                if not self.do(award, delay=850):
                    break
                waiting_for_award = False
            elif state in buttons:
                if not self.do(buttons[state], delay=750):
                    break
                waiting_for_award = True
                timeout = 8500
            elif state == "Panel":
                # The recognized click target is BackButton. The remaining
                # rows can include "前往"; pressing them would enter new tasks.
                if not self.do(panel, delay=800):
                    break
                can_finish = True
            elif state == "Map":
                if can_finish:
                    if self.no_reward_dot():
                        return
                    if reopened:
                        break
                    reopened = True
                if not self.do(book, delay=1200):
                    break
                can_finish = False
            else:
                break
        raise Pending("末关奖励页的领取状态或退出结果仍待核实。")

    def no_reward_dot(self):
        for sample in range(2):
            if sample and self.c.stop.wait(.24):
                raise InterruptedError
            if not self.match({"Book":both(BOOK, EVENT)}, 700):
                return False
            if reward_book_badge(self.screen()) is not False:
                return False
        return True


def run_story(commission):
    return _run_modes(commission, tuple(MODES), "storyProgress")


def run_exploration(commission, review_stage=None, previous_victory=False, reward_checkpoint=None):
    """Use the current game session to first-clear this event's exploration map only."""
    return _run_modes(commission, ("explore",), "exploration", review_stage, previous_victory, reward_checkpoint)


def _run_modes(commission, modes, phase_key, review_stage=None, previous_victory=False, reward_checkpoint=None):
    ui = StoryUI(commission)
    progress = {"event":"14101","mode":modes[0],"storyWins":0,"exploreWins":0,"storyScenes":0,"rewards":0,
                "confirmedExplorationStages":[],"rewardsChecked":False}
    commission.story_progress = progress
    if phase_key == "exploration":
        signature = commission.limbo_process()
        if signature:
            progress["session"] = signature
    def phase(message, state="running"):
        commission.phase(phase_key, state, message)
    closing_rewards = previous_victory and review_stage in BATTLES and type(reward_checkpoint) is int and 0 <= reward_checkpoint <= 76
    if closing_rewards:
        progress.update(lastStage=f"{review_stage:02d} {TITLES[review_stage]} · 探索", recoveredVictoryStage=review_stage,
                        confirmedExplorationStages=list(BATTLES), rewards=reward_checkpoint)
    phase("正在复核原账号已通关的探索奖励册。" if closing_rewards else "正在核对《亚特兰蒂斯谋杀案》的当期活动地图。")
    try:
        if review_stage is None:
            ui.enter()
        elif not closing_rewards:
            if review_stage not in BATTLES or modes != ("explore",):
                raise Pending("原委托的探索关号未核实。")
            progress["lastStage"] = f"{review_stage:02d} {TITLES[review_stage]} · 探索"
            if not previous_victory or ui.mode(900) != "explore":
                result = ui.settled_exploration(review_stage)
                progress["recoveredVictoryStage"] = review_stage
                phase(f"已在原战斗结算画面核实探索 {review_stage:02d} 胜利，正在返回地图。")
                if not ui.do(result,delay=1000) or not ui.after_win("explore",review_stage):
                    raise Pending("已核实原战斗胜利，返回探索地图待核实。")
            progress["recoveredVictoryStage"] = review_stage
        for mode in modes:
            progress["mode"] = mode
            if not closing_rewards:
                ui.select(mode)
            for stage in (() if closing_rewards else catalog(mode)):
                phase(f"正在核对{MODES[mode]} {stage:02d} {TITLES[stage]} 的通关星标。")
                marks = ui.inspect(mode, stage)
                if not marks or any(mark not in ("lit", "dim") for mark in marks):
                    raise Pending("关卡星标尚未核实。")
                for index in range(len(marks)):
                    if marks[index] == "lit":
                        continue
                    if review_stage is not None:
                        raise Pending(f"探索 {stage:02d} 的通关星标与原委托不符，已保留现场。")
                    difficulty = DIFFICULTIES[index] if mode == "story" else "探索"
                    label = f"{stage:02d} {TITLES[stage]} · {difficulty}"
                    progress["lastStage"] = label
                    phase(f"已核实 {label} 尚未通关。")
                    outcome = ui.play(mode, stage, index, lambda:phase(f"正在核对 {label} 的入场与消耗。"))
                    if outcome == "victory":
                        key = "storyWins" if mode == "story" else "exploreWins"
                        progress[key] += 1
                        phase(f"已核实 {label} 的战斗胜利。")
                        if not ui.after_win(mode, stage):
                            raise Pending("已记录胜利，返回地图的过程待核实。")
                    elif outcome not in ("scene", "continued"):
                        raise Pending("本次挑战未能胜利。" if outcome == "defeat" else "当前战斗的结果待核实。")
                    marks = ui.inspect(mode, stage)
                    if marks[index] != "lit":
                        raise Pending("已进入关卡，返回地图后通关星标未核实。")
                    if outcome == "scene":
                        progress["storyScenes"] += 1
                        phase(f"剧情 {label} 已结束，地图通关星标已确认。")
                if mode == "explore" and marks == ("lit",):
                    progress["confirmedExplorationStages"].append(stage)
            phase(f"{MODES[mode]}末关通关已核实，正在查看奖励册。")
            def on_award():
                progress["rewards"] += 1
                phase(f"已看到{MODES[mode]}末关奖励册的游戏发奖回执。")
            if closing_rewards:
                ui.reward(mode, on_award, resume=True)
            else:
                ui.reward(mode, on_award)
            if mode == "explore":
                progress["rewardsChecked"] = True
        if not commission.home()[0]:
            raise Pending("奖励已核对，尚未确认返回游戏主界面。")
    except Pending as error:
        phase(f"{MODES[progress['mode']]}模式 · {error}", "unverified")
        return False
    if phase_key == "exploration":
        if progress["confirmedExplorationStages"] != list(BATTLES) or not progress["rewardsChecked"]:
            phase("探索关卡星标或奖励册仍待核实。", "unverified")
            return False
        phase(f"探索模式 10 关已核实通关，本次战斗胜利 {progress['exploreWins']} 场，奖励册已核对。", "done")
        return True
    phase(f"两种模式及奖励册已核对。故事胜利 {progress['storyWins']} 场，探索胜利 {progress['exploreWins']} 场，"
          f"剧情通关 {progress['storyScenes']} 关，已确认游戏发奖弹窗 {progress['rewards']} 次。", "done")
    return True
