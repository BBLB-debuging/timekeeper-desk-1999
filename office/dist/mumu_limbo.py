"""Play new Limbo halves using only visible CN game screens and confirmed teams."""
import re
import time


def text_node(pattern, roi=None, single=False):
    return {"type": "OCR", "param": {"expected": pattern, "roi": roi or [0, 0, 1280, 720],
                                     "only_rec": single}}


def both(*recognitions):
    return {"type": "And", "param": {"all_of": [{"recognition": r} for r in recognitions], "box_index": 0}}


ROMAN = ("", "[ⅠI1]", "(?:Ⅱ|[I1]{2})", "(?:Ⅲ|[I1]{3})", "(?:Ⅳ|[I1]V)",
         "[ⅤV]", "(?:Ⅵ|V[I1])", "(?:Ⅶ|V[I1]{2})")


def segment_pattern(floor, half):
    return rf"深眠片段\s*[·•.・]?\s*{ROMAN[floor]}\s*[-－—–]\s*0{half}(?!\d)"


class LimboUI:
    formation_slots = [(565,87),(731,147),(897,119),(1063,87)]
    def __init__(self, commission):
        self.c = commission
        self.last_check = ""
        self.verified_floor = None

    def source(self, name):
        return self.c.resource.get_node_data(name)["recognition"]

    def match(self, choices, timeout=2000):
        names = ["TKL" + key for key in choices]
        nodes = {"TKLDetect": {"next": names, "timeout": timeout}}
        for name, rec in zip(names, choices.values()):
            nodes[name] = {"recognition": rec, "action": "DoNothing", "next": []}
        _, hits = self.c.task("TKLDetect", nodes, names)
        return next((key for key in choices if "TKL" + key in hits), None)

    def do(self, rec, action="Click", delay=500):
        nodes = {"TKLGuard": {"next": ["TKLAct"], "timeout": 4000},
                 "TKLAct": {"recognition": rec, "action": action, "next": [], "post_delay": delay}}
        _, hits = self.c.task("TKLGuard", nodes, ["TKLAct"])
        return bool(hits)

    def result(self, key):
        return self.c.tasker.get_latest_node("TKL" + key).recognition

    def enter_target(self, target):
        """Select only an identified EX-N on the planet overview."""
        map_flag = self.source("LimboStageFlag")
        overview = self.source("LimboStageRightest")
        targets = ["LimboStageFlag", "TKLOverview", "LucidscapeUnlocked", "[JumpBack]LimboEntry",
                   "[JumpBack]ArtificialSleepwalking", "[JumpBack]EnterTheShow"]
        nodes = {"TKLNavTarget": {"next": targets, "timeout": 14000},
                 "TKLOverview": {"recognition": overview, "next": []}}
        for key in ("LimboStageFlag", "LucidscapeUnlocked"):
            nodes[key] = {"action": "DoNothing", "next": []}
        for key in ("LimboEntry", "ArtificialSleepwalking", "EnterTheShow"):
            nodes[key] = {"next": [], "max_hit": 3}
        _, hits = self.c.task("TKLNavTarget", nodes, targets[:3])
        if "LucidscapeUnlocked" in hits:
            return "locked"
        if "LimboStageFlag" in hits:
            # Completed maps hide the EX label under MAP FINISH. The reward
            # panel identifies the actual map before any challenge or reset.
            return "map"
        elif "TKLOverview" not in hits:
            self.last_check = "从游戏主界面进入深眠星球总览"
            return "unknown"
        # A swipe affects the overview only. Scan both directions if the
        # previously visited planet was off screen.
        target_label = both(text_node(ex_pattern(target)), overview)
        planet_name = text_node(rf"^深眠片段\s*[·•.・]?\s*{ROMAN[target]}\s*$", [0, 105, 1280, 255])
        labels = {}
        centers = {1: (187, 290), 2: (539, 365), 3: (877, 311), 5: (248, 316), 6: (601, 364), 7: (953, 312)}
        if target <= 3:
            # At the left end, tie the caption and printed EX-1 marker to
            # the same planet. Only move to an adjacent slot if its caption
            # also reads as an unlocked Limbo segment.
            caption = {"type": "TemplateMatch", "param": {"template": "limbo-planet-one.png",
                       "roi": [69, 148, 222, 61], "threshold": 0.94}}
            reward = {"type": "TemplateMatch", "param": {"template": "limbo-first-reward.png",
                      "roi": [78, 405, 86, 56], "threshold": 0.91}}
            labels["Edge"] = both(caption, reward, overview)
        elif target >= 5:
            caption = {"type": "TemplateMatch", "param": {"template": "limbo-planet-seven.png",
                       "roi": [821, 162, 236, 65], "threshold": 0.94}}
            reward = {"type": "TemplateMatch", "param": {"template": "limbo-last-reward.png",
                      "roi": [838, 421, 80, 53], "threshold": 0.91}}
            labels["Edge"] = both(caption, reward, overview)
        if target in centers and target not in (1, 7):
            cx, cy = centers[target]
            labels["Edge"] = both(labels["Edge"], text_node("深眠片段", [cx-139, cy-147, 277, 89]))
        if target != 1:
            labels["PlanetName"] = planet_name
            labels["TargetPlanet"] = target_label
        directions = (1, 1, 1, 1, -1, -1, -1, -1, -1, -1)
        if target == 1:
            directions = (1,) * 7
        elif target >= 5:
            directions = tuple(-direction for direction in directions)
        for _step, direction in enumerate(directions):
            # Prefer the known page end over ambiguous OCR (VII can appear
            # as VI). Fall back to title navigation when that end is locked.
            probes = ({"Edge": labels["Edge"]} if target in centers and _step < 3 else labels)
            hit = self.match(probes, 700)
            if hit:
                # M9A's stage-name button lies below its text (the text itself
                # opens the enemy detail window). EX identity is re-read inside.
                if hit == "Edge":
                    if self.c.stop.wait(0.65):
                        raise InterruptedError
                    cx, cy = centers[target]
                    click = {"type": "Click", "param": {"target": [cx - 9, cy - 9, 18, 19]}}
                    entered = self.do(labels[hit], click, delay=1200)
                elif hit == "PlanetName":
                    click = {"type": "Click", "param": {"target_offset": [80, 100, -140, 0]}}
                    entered = self.do(both(labels[hit], overview), click, delay=1000)
                else:
                    entered = self.do(target_label, delay=1000)
                if entered and self.match({"Entered": map_flag}, 4000):
                    return "map"
                self.last_check = f"从星球总览打开 EX-{target} 地图"
                return "unknown"
            begin, end = (250, 1010) if direction > 0 else (1010, 250)
            if not self.do(overview, {"type": "Swipe", "param": {"begin": [begin, 360, 6, 6],
                           "end": [end, 360, 6, 6], "duration": 480}}, 550):
                break
        self.last_check = f"在星球总览找到 EX-{target} 标题"
        return "unknown"

    def inspect_floor(self, target, *, relocate=True):
        title = self.source("LimboStarsMainFlag")
        map_flag = self.source("LimboStageFlag")
        close = {"type": "Click", "param": {"target": [681, 654, 85, 43]}}
        if self.match({"RewardTitle": title}, 450):
            # The tabs allow browsing other planets' rewards. On recovery
            # reopen from this map so a previously selected tab cannot identify it.
            if not self.do(title, close) or not self.match({"Map": map_flag}, 4500):
                self.last_check = "从已打开的酬劳页返回当前地图"
                return "unknown", None
        location = self.enter_target(target)
        if location != "map":
            return location, None
        reward_button = {"type": "Click", "param": {"target": [171, 643, 16, 17]}}
        for _ in range(3):
            if not self.do(map_flag, reward_button, delay=900):
                self.last_check = "从深眠地图开启本层酬劳"
                return "unknown", None
            if self.match({"Title": title}, 2600):
                break
        else:
            self.last_check = "从深眠地图开启本层酬劳"
            return "unknown", None
        floor = self.match({"Floor" + str(n): both(text_node(ex_pattern(n), [0, 0, 700, 280]), title)
                            for n in range(1, 8)})
        score = self.match({"Stars" + str(n): both(text_node(rf"^{n}\s*/\s*6$", [1024, 94, 76, 53], True), title)
                            for n in range(7)})
        if not floor or not score:
            self.last_check = "读取本层 EX 编号或酬劳星数"
            return "unknown", None
        if not self.do(title, close) or not self.match({"Map": self.source("LimboStageFlag")}, 4500):
            self.last_check = "从本层酬劳返回地图"
            return "unknown", None
        self.verified_floor = int(floor[5:])
        if target and self.verified_floor != target and relocate:
            back = both(self.source("BackButtonForLimbo"), map_flag)
            if self.do(back, delay=1200) and self.match({"Overview": self.source("LimboStageRightest")}, 4500):
                self.verified_floor = None
                return self.inspect_floor(target, relocate=False)
        return self.verified_floor, int(score[5:])

    def open_reset_panel(self, floor):
        if self.verified_floor != floor:
            return False
        map_flag = self.source("LimboStageFlag")
        reset = text_node("^梦境重置$")
        button = {"type": "Click", "param": {"target": [77, 642, 17, 18]}}
        map_reset = text_node("梦境重置", [49, 674, 74, 24], True)
        return self.do(both(map_reset, map_flag), button) and bool(self.match({
            "ResetPanel": both(reset, text_node("暂无完成的片段|请选择需要重置的片段"))}, 4500))

    def panel_half(self, floor):
        """Inspect the two reset-list rows. Selecting a row only previews it."""
        title = text_node("^梦境重置$")
        unselected = both(text_node("请选择需要重置的片段"), title)
        if self.match({"Empty": both(text_node("暂无完成的片段"), title)}):
            return 1
        if not self.match({"Choices": unselected}) or not self.select_row(2, unselected):
            return "unknown"
        state = self.match({"Lower": both(text_node(segment_pattern(floor, 2)), title),
                            "Disabled": unselected}, 2500)
        if state == "Lower":
            return "complete"
        if state == "Disabled" and self.select_row(1, unselected):
            upper = both(text_node(segment_pattern(floor, 1)), title)
            lower = both(text_node(segment_pattern(floor, 2)), title)
            # The unplayed row ignores a click. Require the selected upper
            # preview to persist after a second click on the identified 02.
            if self.select_row(2, upper) and self.match({
                    "Lower": lower, "StillUpper": upper}, 2500) == "StillUpper":
                return 2
        return "unknown"

    def select_row(self, half, state):
        # The italic 01/02 labels are outside the actual hit boxes and
        # frequently invisible to OCR. Only the circles select a preview.
        layout = both(text_node("^梦境重置$", [475, 18, 340, 89]),
                      text_node("将重置到梦境片段", [160, 415, 300, 85]),
                      text_node("苏醒角色", [490, 415, 350, 85]))
        x = 532 if half == 1 else 752
        return self.do(both(layout, state), {"type": "Click", "param": {"target": [x, 278, 15, 16]}}, 650)

    def close_panel(self, floor):
        return self.do(both(self.source("BackButtonForLimbo"), text_node("^梦境重置$"))) and bool(
            self.match({"Map": self.source("LimboStageFlag")}, 4500))

    def resume_scene(self, floor, possibly_entered):
        """Identify the retained scene without dismissing combat or a confirm."""
        if not possibly_entered and self.match({"ScopedPrompt": self.reset_confirmation(floor)}, 2800):
            self.verified_floor = floor
            return "dialog"
        target_map = both(self.source("LimboStageFlag"), text_node("梦境重置|关卡详情", [0, 620, 365, 100]))
        overview = both(text_node("^深眠域$", [0, 540, 445, 180]), self.source("LimboStageRightest"))
        probes = {"Dialog": text_node("是否确[认定]"), "Battle": text_node("敌我情报"),
                  "Formation": both(self.source("LimboActionFlag_1"), self.source("TeamlistOff")),
                  "Roster": self.source("TeamlistOpen"), "Victory": self.source("LimboVictory_1"),
                  "Defeat": self.source("LimboFailed"), "Map": target_map, "Overview": overview,
                  "Reward": self.source("LimboStarsMainFlag"),
                  "Panel": both(text_node("^梦境重置$"), text_node("苏醒角色|请选择需要重置的片段|暂无完成的片段"))}
        scene = self.match(probes, 3500)
        if possibly_entered and scene in ("Battle", "Victory", "Defeat"):
            return scene.lower()
        if scene == "Victory":
            return "settled"
        if scene == "Panel" and not possibly_entered:
            return self.close_panel(floor)
        if scene == "Roster" and not possibly_entered:
            if not self.do(both(self.source("BackButtonForLimbo"), probes["Roster"])):
                return False
            scene = self.match({"Formation": probes["Formation"]}, 5000)
        if scene == "Formation" and not possibly_entered:
            return self.do(both(self.source("BackButtonForLimbo"), probes["Formation"])) and bool(
                self.match({"Map": target_map}, 5000))
        return scene == "Map" or scene in ("Reward", "Overview") and not possibly_entered

    def reset_target(self, floor, report):
        """The main button opens a second dialog. Only confirm this planet's 01."""
        title = text_node("^梦境重置$")
        first = text_node(segment_pattern(floor, 1))
        second = text_node(segment_pattern(floor, 2))
        if not self.select_row(1, both(second, title)) or not self.match({"Upper": both(first, title)}):
            return "scope"
        if not self.do(both(text_node("^确认重置$"), title, first)):
            return "scope"
        return self.confirm_reset(floor, report)

    def reset_confirmation(self, floor):
        # The CN client interpolates its selected battle name into messagebox
        # 1001. Refuse unrelated dialogs, including season/other-stage resets.
        prompt = r"重置后.{0,2}此梦境将恢复到片段\s*" + segment_pattern(floor, 1) + r"\s*挑战前.{0,3}是否确[认定]"
        body = text_node(prompt, [262, 291, 755, 52], True)
        if floor == 1:
            # Readable exact sentence and a separately matched red I-01.
            # A change in scope or a different numeral cannot pass on layout.
            full = {"type": "TemplateMatch", "param": {"template": "limbo-reset-one-prompt.png",
                    "roi": [278, 296, 723, 43], "threshold": 0.985}}
            label = {"type": "TemplateMatch", "param": {"template": "limbo-reset-one-label.png",
                     "roi": [695, 299, 90, 36], "threshold": 0.95}}
            sentence = {"type": "Or", "param": {"any_of": [{"recognition": body}, {"recognition": full}]}}
            body = both(label, sentence)
        return both(text_node("^确认$", [765, 400, 81, 40], True), body, text_node("取消", [425, 400, 105, 40], True))

    def confirm_reset(self, floor, report):
        confirm = self.reset_confirmation(floor)
        if not self.match({"ScopedReset": confirm}, 3500):
            return "scope"
        report("reset_pending", "已核实本星球上半的重置提示，正在确认一次并复查地图。")
        if not self.do(confirm) or not self.match({"Map": self.source("LimboStageFlag")}, 6000):
            return "pending"
        if not self.open_reset_panel(floor) or self.panel_half(floor) != 1:
            return "pending"
        report("reset", "游戏显示本星球暂无完成的片段，已核实重置。")
        return "ready" if self.close_panel(floor) else "pending"

    def team(self, number):
        import re
        import numpy as np
        from PIL import Image

        if type(number) is not int or number not in (1, 2):
            self.last_check = "当前半场没有对应的第一或第二编队"
            return False
        team_name = ("第一编队", "第二编队")[number - 1]
        def slot_badges(positions):
            # A deployed hero and its preset thumbnail both carry the same
            # white afflatus glyph on a coloured badge. Empty positions on the
            # formation still show their psychube, so inspect the hero corner.
            job = self.c.tasker.controller.post_screencap().wait()
            frame = job.get() if job.succeeded else None
            if frame is None or len(frame.shape) != 3 or frame.shape[2] < 3:
                return None
            h, w = frame.shape[:2]
            if h < 450 or abs(w / h - 16 / 9) > 0.015:
                return None
            pixels = np.asarray(Image.fromarray(frame[:, :, :3]).resize((1280, 720), Image.Resampling.BILINEAR))
            badges = []
            for x, y in positions:
                area = pixels[y + 2:y + 19, x + 2:x + 19]
                dark, light = np.percentile(area.max(axis=2), (10, 95))
                color = np.median(pixels[y + 1:y + 7, x + 2:x + 10], axis=(0, 1))
                badges.append(color if light > 170 and light - dark > 65 else None)
            return badges

        opened = self.source("TeamlistOpen")
        dropdown = self.source("TeamlistOff")
        ready = self.source("LimboActionFlag_1")
        for attempt in range(2):
            self.last_check = f"从编队页打开预设列表，核对{team_name}"
            if not self.do(both(dropdown, ready)) or not self.match({"Roster": opened}, 5500):
                return False
            self.last_check = f"定位列表顶部的{team_name}"
            previous = None
            for _ in range(10):
                box = self.row(0, opened)
                if box is None:
                    return False
                x, y, w, h = box
                if not self.match({"FirstName": text_node(".+", [x + 38, y, w + 72, h], True)}):
                    return False
                result = self.result("FirstName").best_result
                name = (getattr(result, "text", "") or "").strip()
                if not name:
                    return False
                if name and previous == (name, y):
                    break
                previous = (name, y)
                if not self.do(opened, {"type": "Swipe", "param": {"begin": [880, 160, 20, 20],
                               "end": [880, 610, 20, 20], "duration": 600}}, 650):
                    return False
            else:
                return False
            box = self.row(number - 1, opened)
            if box is None:
                return False
            x, y, w, h = box
            roi = [x + 708, y + 73, w + 108, h + 32]
            active = both(text_node("^使用中$", roi), opened)
            available = both(text_node("^使用$", roi), opened)
            self.last_check = f"核对{team_name}的「使用中」标记"
            status = self.match({"ActiveTeam": active, "AvailableTeam": available})
            if status == "ActiveTeam":
                # The returned formation displays the selected preset name above
                # “TEAM SELECTION”. Read the same row in both screens.
                self.last_check = f"读取{team_name}的预设名称"
                if not self.match({"SelectedName": text_node(".+", [x + 38, y, w + 72, h], True)}):
                    return False
                result = self.result("SelectedName").best_result
                name = (getattr(result, "text", "") or "").strip()
                if not name:
                    return False
                expected = slot_badges([(x + dx, y + 59) for dx in (19, 166, 314, 461)])
                if expected is None or all(badge is None for badge in expected):
                    self.last_check = f"读取{team_name}「{name}」预设中的上阵成员"
                    return False
                self.last_check = f"在出战页核对{team_name}「{name}」"
                # Detect the text block first; recognizing the entire button
                # as one line can invent characters in its empty left margin.
                label = text_node("^" + re.escape(name) + "$", [736, 630, 209, 37])
                if not self.do(both(self.source("BackButton"), opened)) or not self.match({"Formation": both(ready, dropdown, label)}, 5000):
                    return False
                self.last_check = f"核对{team_name}「{name}」的上阵成员，检查苏醒或缺位"
                actual = slot_badges(self.formation_slots)
                if actual is None:
                    return False
                for roster, formation in zip(expected, actual):
                    if roster is None or formation is None:
                        if roster is not formation:
                            return False
                    elif np.abs(roster - formation).max() > 28:
                        return False
                self.last_check = ""
                return True
            if status != "AvailableTeam" or attempt or not self.do(available, delay=800):
                return False
        return False

    def row(self, index, opened):
        anchor = self.source("TeamListEditRoi")
        anchor = {"type": "TemplateMatch", "param": {**anchor["param"], "order_by": "Vertical", "index": index}}
        if not self.match({"Row": both(anchor, opened)}):
            return None
        return self.result("Row").box

    def fight(self, floor, half, before_entry=None, on_battle=None):
        if self.verified_floor != floor:
            return "unknown"
        stage = both(self.source("LimboStageLightest_" + str(half)), self.source("LimboStageFlag"))
        ready = self.source("LimboActionFlag_" + str(half))
        lighting = None
        if floor == 1 and half == 2:
            lighting = both({"type": "TemplateMatch", "param": {"template": "limbo-one-lower-marker.png",
                            "roi": [368, 350, 100, 132], "threshold": 0.87}}, self.source("LimboStageFlag"))
        for _ in range(3):
            if lighting and self.match({"LowerMarker": lighting}, 700):
                clicked = self.do(lighting, {"type": "Click", "param": {"target": [410, 409, 7, 13]}}, 750)
            elif self.match({"Spot": stage}, 1400):
                x, y, w, h = self.result("Spot").box
                click = {"type": "Click", "param": {"target": [x + w // 2, y + h // 2, 2, 2]}}
                clicked = self.do(stage, click, delay=750)
            else:
                clicked = False
            if not clicked:
                return "unknown"
            if self.match({"Formation": ready}, 7200):
                break
        else:
            return "unknown"
        if not self.team(half):
            return "team"
        if before_entry:
            before_entry()
        try:
            if not self.do(both(ready, self.source("TeamlistOff")), delay=1000):
                return "pending"
            return self.await_battle(on_battle)
        except InterruptedError:
            raise
        except Exception:
            return "pending"

    def await_battle(self, on_battle=None, *, observe_only=False):
        with self.c.battle_playback():
            return self._wait_for_outcome(on_battle, observe_only)

    def _wait_for_outcome(self, on_battle, observe_only, outcomes=None):
        # The native auto button rotates while enabled. Click at most once,
        # only after observing its stationary icon across independent frames.
        stationary = {"type": "TemplateMatch", "param": {"template": "limbo-auto-idle.png",
                      "roi": [1070, 12, 80, 65], "threshold": 0.96, "green_mask": True}}
        battle = text_node("敌我情报", [0, 34, 220, 82])
        idle = both(stationary, battle)
        special = both(text_node("SPECIAL", [485, 175, 320, 100]), battle)
        round_pattern = r"回合\s*[:：]?\s*(\d{1,2})\s*/\s*(\d{1,2})"
        round_label = text_node(round_pattern, [112, 34, 102, 32], True)
        if outcomes is None:
            outcomes = {"Victory": self.source("LimboVictory_1"), "Defeat": self.source("LimboFailed")}
        allow_auto = allow_close = not observe_only
        started = time.monotonic()
        deadline = started + 240
        hard_deadline = started + 20 * 60
        last_round = 0
        total_rounds = None
        while time.monotonic() < min(deadline, hard_deadline):
            probes = dict(outcomes)
            if allow_close:
                probes["Rules"] = special
            if allow_auto:
                probes["IdleAuto"] = idle
            probes["Round"] = round_label
            state = self.match(probes, 4000)
            if state in outcomes:
                return state.lower()
            if state == "Rules":
                self.do(special)
                allow_close = False
            if state == "IdleAuto":
                for interval in (0.23, 0.37):
                    if self.c.stop.wait(interval):
                        raise InterruptedError
                    if not self.match({"IdleAuto": idle}, 220):
                        break
                else:
                    self.do(idle)
                    allow_auto = False
            if state == "Round":
                records = self.result("Round").filtered_results
                parsed = re.fullmatch(round_pattern, records[0].text.strip()) if records else None
                if parsed:
                    current, total = map(int, parsed.groups())
                    if (last_round < current <= total and (total_rounds is None or total == total_rounds)
                            and self.match({"BattleHUD": battle}, 650)):
                        if not last_round and on_battle:
                            on_battle()
                        last_round, total_rounds = current, total
                        deadline = time.monotonic() + 240
                if self.c.stop.wait(0.7):
                    raise InterruptedError
        return "pending"

    def dismiss_outcome(self, outcome):
        receipt = self.source("LimboVictory_1" if outcome == "victory" else "LimboFailed")
        map_flag = self.source("LimboStageFlag")
        # Returning from a fight can load the map for several seconds. Retry
        # clicks only on the same result and give the loading screen time.
        for _ in range(3):
            self.do(receipt, delay=1000)
            state = self.match({"Map": map_flag, "Receipt": receipt}, 15000)
            if state == "Map":
                return True
            if state != "Receipt":
                break
        return bool(self.match({"Map": map_flag}, 7500))


def ex_pattern(floor):
    # Exact suffix: EX-1 cannot match EX-10. The CN scene table uses EX-1..EX-7.
    return rf"^\s*[Ee][Xx]\s*[-－—–]\s*{floor}\s*$"


def run_limbo(commission, config, *, resume=None):
    """Keep the game open whenever battle or reset disposition is uncertain."""
    threshold = config.get("manualFrom", 5)
    target = config.get("testFloor")
    if (type(threshold) is not int or not 1 <= threshold <= 8
            or target is not None and (type(target) is not int or not 1 <= target < threshold)):
        commission.phase("limbo", "failed", "深眠星球设置无效。")
        return True
    ui = LimboUI(commission)
    receipts = list(resume["receipts"]) if resume else []
    floor = target
    half = stars = None
    def report(reason, message, status="running"):
        progress = {"reason": reason}
        for key, value in (("floor", floor), ("half", half), ("stars", stars)):
            if type(value) is int:
                progress[key] = value
        commission.record_limbo(list(receipts), progress)
        commission.phase("limbo", status, message)

    def verify_final():
        nonlocal stars
        stars = None
        report("inspecting", f"EX-{target} 上下半胜利均已记录，正在核对本层总星和两个片段的通关记录。")
        actual, score = ui.inspect_floor(target, relocate=False)
        if actual != target or type(score) is not int or not 2 <= score <= 6:
            report("unknown", f"EX-{target} 两场胜利已保留，最终星数待核实。", "unverified")
            return False
        stars = score
        if not ui.open_reset_panel(target) or ui.panel_half(target) != "complete" or not ui.close_panel(target):
            report("unknown", f"EX-{target} 已核实 {stars}/6 星，两场胜利已保留，片段名单待核实。", "unverified")
            return False
        report("complete", f"EX-{target} 上半第 1 编队、下半第 2 编队各胜利一次，本层最终 {stars}/6 星。", "done")
        return True

    reset_checked = bool(resume and (resume["resetConfirmed"] or receipts))
    pending_reset = bool(resume and resume["resetAttempted"] and not reset_checked)
    pending_entry = bool(resume and resume["hadPossibleEntry"])
    if resume:
        scene = ui.resume_scene(target, pending_entry) if target and target == resume["floor"] else None
        if not scene:
            report("unknown", "续单未核实当前为目标星球的安全地图或总览，请在 MuMu 查看。", "unverified")
            return False
        if scene == "dialog":
            if resume["resetAttempted"] or receipts or ui.confirm_reset(target, report) != "ready":
                report("reset_check", "原单的重置尚未核实，保留当前画面。", "unverified")
                return False
            reset_checked = True
        if scene == "settled":
            if not receipts or receipts[-1]["floor"] != target or not ui.dismiss_outcome("victory"):
                report("unknown", "当前胜利画面尚未与原单已记录的半场核对。", "unverified")
                return False
            reset_checked = True
            if {r["half"] for r in receipts if r["floor"] == target} == {1, 2}:
                return verify_final()
        if scene in ("victory", "defeat", "battle"):
            half = resume.get("entryHalf")
            if not pending_entry or type(half) is not int or half not in (1, 2):
                report("pending", "缺少原单的入场半场记录，已保留游戏。", "unverified")
                return False
            # Process and login continuity were checked by the executor. The
            # original entering event recorded this floor, half and active team.
            # Never click Start on recovery. Observe the existing fight only.
            on_battle = lambda: report("battling", f"EX-{target} 第 {half} 关已进入战斗，正在等待结算。")
            outcome = ui.await_battle(on_battle, observe_only=True) if scene == "battle" else scene
            if outcome == "victory":
                if not any(r["floor"] == target and r["half"] == half for r in receipts):
                    receipts.append({"floor": target, "half": half, "team": half})
                report("victory", f"已核对原单 EX-{target} 第 {half} 关留存的胜利结算。")
                if not ui.dismiss_outcome("victory"):
                    report("unknown", "胜利已记录，返回地图待核实。", "unverified")
                    return False
                pending_entry = False
                reset_checked = True
                if half == 2:
                    if {r["half"] for r in receipts if r["floor"] == target} == {1, 2}:
                        return verify_final()
                    report("unknown", "下半胜利已核实，上半未见原单胜利回执。", "unverified")
                    return False
            elif outcome == "defeat":
                report("defeat", f"原单 EX-{target} 第 {half} 关已出现失败结算。", "unverified")
                return ui.dismiss_outcome("defeat")
            else:
                report("pending", "继续观察后仍未核实胜负，已保留原战斗。", "unverified")
                return False
    report("inspecting", f"正在定位复测星球 EX-{target}。" if target else "正在核对本期深眠星球和已通关的半场。")
    # A checkpoint can be reset on an earlier planet even while later planets
    # stay visible. A rightmost label only describes the current viewport.
    expected_floor = target or 1
    for _ in range(22):
        half = None
        floor, stars = ui.inspect_floor(expected_floor)
        if floor == "locked":
            if not target and expected_floor > 1:
                floor = expected_floor
                report("unknown", f"前面的星球已通关，EX-{floor} 的解锁状态尚未核实。", "unverified")
                return False
            report("locked", "人工梦游页面显示深眠域尚未解锁。", "skipped")
            return True
        if type(floor) is not int or floor != expected_floor:
            step = ui.last_check or "核对目标星球"
            if not target:
                floor, stars = expected_floor, None
                step = f"确认 EX-{floor} 的地图与解锁状态"
            report("unknown", f"待核实步骤：{step}。已保留当前游戏画面。", "unverified")
            return False
        finished = stars == 6 or bool(ui.match({"Finished": ui.source("LimboFinish")}, 650))
        if target or not finished:
            if target and not reset_checked:
                report("reset_check", f"核对 EX-{floor} 上下半通关记录和本星球重置范围。")
            if not ui.open_reset_panel(floor):
                report("unknown", f"未核实 EX-{floor} 的梦境重置面板，已保留现场。", "unverified")
                return False
            action = ui.panel_half(floor)
            if pending_entry:
                # A map alone cannot identify the account's previous result.
                # A last snapshot with an unmatched entry is never replayed.
                report("pending", "本单曾尝试入场，未核实该半场胜负。已保留游戏记录。", "unverified")
                return False
            if pending_reset:
                if action != 1:
                    report("reset_pending", "原单已提交一次重置，尚未证实本层回到挑战前。已保留现场。", "unverified")
                    return False
                report("reset", "原单已提交重置，现已核实该星球暂无完成的片段。")
                reset_checked = True
                pending_reset = False
            if target and not reset_checked and action == 2:
                report("reset_check", f"EX-{floor} 仅核实上半已通关，无法开始整星复测。已保留进度。", "unverified")
                return False
            if action == "complete" and target and not reset_checked:
                reset_checked = True
                outcome = ui.reset_target(floor, report)
                if outcome != "ready":
                    pending = outcome == "pending"
                    report("reset_pending" if pending else "reset_check",
                           "已尝试确认本层重置，结果待核实，请在 MuMu 接手。" if pending else
                           f"未核实重置仅限 EX-{floor} 上半及下半，已保留确认界面。", "unverified")
                    return False
                stars = None
                action = 1
            else:
                reset_checked = True
                if action == "unknown" or not ui.close_panel(floor):
                    report("unknown", f"未核实 EX-{floor} 的半场记录或返回地图，请在 MuMu 查看。", "unverified")
                    return False
        else:
            action = "complete"
        if not target and floor >= threshold and action in (1, 2):
            half = action
            report("manual", f"EX-{floor} {'上半' if half == 1 else '下半'}待挑战，本层 {stars}/6 星，已留给手动挑战。", "manual")
            return True
        if action == "complete":
            if target and {r["half"] for r in receipts if r["floor"] == floor} != {1, 2}:
                report("unknown", f"EX-{floor} 已显示通关，本单尚未核实上下半两场胜利。已保留现场。", "unverified")
                return False
            if target and (type(stars) is not int or stars < 2):
                report("unknown", f"已确认 EX-{floor} 两场胜利，最终星数待核实。", "unverified")
                return False
            if target or floor == 7:
                verified = f"EX-{floor} 已通关" if target else "本期 EX-1 至 EX-7 均已核实通关"
                report("complete", f"{verified}，本次确认胜利 {len(receipts)} 场。", "done" if receipts else "skipped")
                return True
            if not ui.do(both(ui.source("BackButtonForLimbo"), ui.source("LimboStageFlag")), delay=1200):
                report("unknown", f"已核实 EX-{floor} 通关，返回星球总览待确认。", "unverified")
                return False
            expected_floor = floor + 1
            continue
        half = action
        if any(r["floor"] == floor and r["half"] == half for r in receipts):
            report("unknown", f"EX-{floor} 当前指向本单已结算的半场，已停止重复挑战。", "unverified")
            return False
        label = f"EX-{floor} {'上半' if half == 1 else '下半'}"
        report("inspecting", f"正在核对{label}和第 {half} 编队。")
        outcome = ui.fight(floor, half,
                           lambda: report("entering", f"已核对第 {half} 编队，即将提交{label}。"),
                           lambda: report("battling", f"{label}已进入战斗，正在等待结算。"))
        if outcome == "victory":
            receipts.append({"floor": floor, "half": half, "team": half})
            stars = None
            report("victory", f"{label}已出现胜利结算。")
            if not ui.dismiss_outcome("victory"):
                report("unknown", f"{label}胜利已记录，返回地图待核实。", "unverified")
                return False
            if target and half == 2:
                return verify_final()
            continue
        detail = {"defeat": "战斗失败，已停止挑战", "team": "未核实指定编队，已保留编队画面",
                  "pending": "已尝试入场，尚未核实胜负，已保留游戏"}.get(outcome, "未核实入场画面")
        if outcome == "team" and isinstance(ui.last_check, str) and ui.last_check:
            detail = ui.last_check
        report(outcome if outcome in ("defeat", "team", "pending") else "unknown",
               f"{label}{detail}。本次确认胜利 {len(receipts)} 场。", "unverified")
        return outcome == "defeat" and ui.dismiss_outcome("defeat")
    report("unknown", f"已达星球检查上限，本次确认胜利 {len(receipts)} 场。", "unverified")
    return False
