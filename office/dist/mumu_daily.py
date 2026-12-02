"""Ordered local commissions against the official game's visible interface."""
from datetime import datetime, timedelta, timezone
from contextlib import nullcontext
from pathlib import Path
import re
from subprocess import SubprocessError
from time import monotonic

from mumu_login import OtherDeviceLogin, account_role, authenticate, foreground, game_foreground, official_sdk


BEIJING = timezone(timedelta(hours=8))
LOGIN_REWARDS = ("ObtainedAwards", "SignInReward", "AccumulatedSignIn", "BirthdayReward")


def game_day(now=None):
    now = now or datetime.now(BEIJING)
    return (now.astimezone(BEIJING) - timedelta(hours=4)).date().isoformat()


def ocr(text, roi=None, *, single=False):
    return {"recognition": {"type": "OCR", "param": {
        "expected": [text], "roi": roi or [0, 0, 1280, 720], "only_rec": single,
    }}}


def picture(name, roi):
    return {"recognition": {"type": "TemplateMatch", "param": {
        "template": [name + ".png"], "roi": roi, "threshold": 0.88,
    }}}


def together(*nodes):
    return {"recognition": {"type": "And", "param": {"all_of": list(nodes), "box_index": 0}}}


def ticket_number(value):
    if value == 1:
        # The outlined numeral on the VII screen is read as "4" by the OCR model.
        numeral = picture("free-one", [1196, 20, 40, 30])
        numeral["recognition"]["param"]["threshold"] = 0.93
        return numeral
    return ocr(f"^{value}$", [1198, 20, 34, 28], single=True)


def analysis_result():
    return together(ocr(r"胜\s*利", [678,10,473,240]),
                    picture("analysis07-result", [680,220,324,103]),
                    ocr("击败全部敌人", [618,344,240,69]))


def profile_menu():
    # After an SDK login the game can restore its own account/profile menu.
    # Only identify the back arrow together with the three specific menu labels.
    return together("BackButton", ocr("图鉴", [55,475,104,72]), ocr("成就", [161,475,103,72]),
                    ocr("设置", [40,565,490,68]))

def library_offer_close():
    # This crossover page puts an orange gift and a paid pack in the same
    # panel. Only its top-right X is an action target.
    close = picture("chapter-library-x", [1110, 45, 85, 84])
    title = ocr("大英图书馆联动|阅读的一隅", [182, 93, 540, 120])
    price = ocr("组合售价|[¥￥Y]\\s*88", [883, 560, 240, 115])
    return {**together(close, title, price), "action":"Click","max_hit":2,"post_delay":900}


def wheel_popup():
    # The festival introduction advances its free card animation on this
    # specifically labelled image. Subsequent screens use their own controls.
    wheel = picture("chapter-festival-wheel", [557, 297, 144, 115])
    prompt = ocr("点击进行转动", [470, 617, 326, 84])
    return {**together(wheel, prompt), "action":"Click","max_hit":1,"post_delay":1800}


def calendar_views():
    # Reward is the stock M9A header. The lower labels also identify the
    # monthly-pass layout when the changing flavour text is unreadable.
    return {
        "TKCheckInFinished": together("ClosePage", ocr("明日可领|明天可领|明日领取|本期签到已完成|签到奖励已全部领取",
                                                    [117,280,800,260]),
                                      ocr(r"[0-9]+\s*天", [112,190,330,120])),
        "TKRainInfo": together(ocr("^纯雨滴$", [486,175,291,75]),
                               ocr("可用于征集与恢复细胞活性", [492,239,580,53]),
                               ocr("库存", [216,481,190,55])),
        "TKCalendar": together("Reward", {"recognition":{"type":"Or","param":{"any_of":[
            ocr("累计签到|累計簽到|今日奖励|今日獎勵", [550,408,240,147]),
            ocr("月历剩余|月曆剩餘", [690,262,226,74]),
            ocr("[一-鿿]{4}", [445,205,338,99]),
        ]}}}),
    }


def calendar_dismiss():
    views = calendar_views()
    return {
        "TKCloseCheckInFinished": {**views["TKCheckInFinished"], "action":"Click","max_hit":2,"post_delay":900},
        "TKCloseRainInfo": {**views["TKRainInfo"], "action": {"type":"Click","param":{"target":[1057,173,16,16]}},
                            "max_hit":1,"post_delay":800},
        # M9A agent/custom/action/reward.py (RewardHandler): tap outside the
        # card on the 1280x720 reference canvas. Item tiles open item details.
        "TKCloseCalendar": {**views["TKCalendar"],
                            "action":{"type":"Click","param":{"target":[362,279,37,39]}},
                            "max_hit":2,"post_delay":1000},
    }


class Commission:
    def __init__(self, tasker, resource, stop, emit, args, adb, package):
        self.playback = None
        self.tasker, self.resource = tasker, resource
        self.stop, self.emit, self.args, self.adb, self.package = stop, emit, args, adb, package
        self.free = self.material = 0
        self.extra = 0
        self.day = game_day()
        self.free_before = self.free_remaining = None
        self.free_uncertain_entry = False
        self.can_recover_analysis_result = self.recover_analysis_result = False
        self.preflight_sdk_idle = False
        self.material_results = []
        self.material_review = None
        self.story_progress = None
        self.chapter_progress = None
        self.limbo_receipts = self.limbo_progress = None
        self.limbo_session = None
        self.limbo_message = ""
        self.current_phase = "login"
        self.calendar_dismissed = False
        self.home_reconnect_attempted = False
        self.entry_reward_seen = False
        self.session_conflict = None
        self.issues = []
        self.guards = {key: {"enabled": False} for key in (
            "Confirm", "ClickBlank", "ClickHomeCount", "EquipmentOverflowDissociate",
            "EatCandy", "EatMiniCandy", "EatCandyStart", "EatCandyPage", "PsychubeDouble",
        )}
        self.guards["HomeFlag"] = {"action": "DoNothing", "next": []}

    def phase(self, name, status, message):
        self.current_phase = name
        if name == "limbo":
            self.limbo_message = message
        if status in ("failed", "unverified"):
            self.issues.append(message)
        self.emit(phase=name, phaseState=status, message=message, **self.receipt())

    def record_limbo(self, receipts, progress):
        self.limbo_receipts = [dict(row) for row in receipts]
        self.limbo_progress = dict(progress)
        self.emit(**self.receipt())

    def receipt(self):
        result = dict(completed=self.material, freeCompleted=self.free, freeBefore=self.free_before,
                    freeRemaining=self.free_remaining, analysisDay=self.day, freeUncertainEntry=self.free_uncertain_entry,
                    materialResults=self.material_results, extraCompleted=self.extra)
        if self.material_review is not None:
            result["materialReview"] = self.material_review
        if self.story_progress is not None:
            result["storyProgress"] = dict(self.story_progress)
        if self.chapter_progress is not None:
            result["chapterProgress"] = dict(self.chapter_progress)
        if self.limbo_receipts is not None:
            result.update(limboCompleted=len(self.limbo_receipts), limboReceipts=self.limbo_receipts)
        if self.limbo_progress is not None:
            result["limboProgress"] = self.limbo_progress
        if self.limbo_session:
            result["limboSession"] = self.limbo_session
        if self.session_conflict:
            result["sessionConflict"] = self.session_conflict
        return result

    def limbo_process(self):
        if not self.args or not self.adb:
            return None
        from hashlib import sha256
        def read(*command):
            try:
                result = self.adb(self.args, "-s", self.args.address, "shell", *command)
            except (OSError, SubprocessError):
                return ""
            return result.stdout.strip() if result.returncode == 0 else ""
        pid = read("pidof", self.package)
        if not pid.isdigit():
            return None
        boot = read("cat", "/proc/sys/kernel/random/boot_id")
        if len(boot) != 36:
            boot = read("settings", "get", "global", "boot_count")
            if not boot.isdigit():
                return None
        return sha256(f"{self.args.address}/{boot}/{pid}".encode()).hexdigest()

    def battle_playback(self):
        return self.playback.challenge() if self.playback else nullcontext()

    def task(self, entry, overrides, observe=()):
        if self.stop.is_set():
            raise InterruptedError
        job = self.tasker.post_task(entry, {**self.guards, **overrides})
        job = self.playback.wait(job) if self.playback else job.wait()
        if self.stop.is_set():
            raise InterruptedError
        detail = job.get()
        ids = set(detail.node_id_list) if detail else set()
        hits = set()
        for name in observe:
            node = self.tasker.get_latest_node(name)
            if node and node.node_id in ids and node.completed:
                hits.add(name)
        return job.succeeded, hits

    def scheduled_start_block(self):
        """Read visible state; a scheduled order must not exit someone's active game."""
        current = foreground(self.args)
        def sdk_block():
            keyboard = self.adb(self.args, "-s", self.args.address, "shell", "dumpsys", "input_method")
            if keyboard.returncode or "mInputShown=true" in keyboard.stdout:
                return "官服登录页的输入状态尚未空闲，已保留当前页面。"
            self.preflight_sdk_idle = True
            return None
        if official_sdk(current):
            return sdk_block()
        if not game_foreground(current):
            process = self.adb(self.args, "-s", self.args.address, "shell", "pidof", self.package)
            if process.returncode != 1 or process.stdout.strip() or process.stderr.strip():
                return "游戏仍在后台运行，无法确认玩家是否正在战斗。"
            launcher = self.adb(self.args, "-s", self.args.address, "shell", "cmd", "package",
                                "resolve-activity", "--brief", "-a", "android.intent.action.MAIN",
                                "-c", "android.intent.category.HOME")
            packages = [s.split("/", 1)[0].strip() + "/" for s in launcher.stdout.splitlines() if "/" in s]
            if not any(p in current for p in packages):
                return "模拟器当前显示其他应用，已保留前台页面。"
            return None
        # Copy recognition definitions only. None of the observed stock nodes'
        # actions, callbacks or successors are carried into the preflight.
        source = self.resource.get_node_data
        observed = {
            "TKBusyCombat": ocr("轮次|回合|敌我情报", [20, 25, 240, 90]),
            "TKBusyPause": ocr("继续战斗|退出战斗|重新挑战|放弃战斗"),
            "TKBusyReplay": {"recognition": source("ReplayingNoNext")["recognition"]},
            "TKBusyTeam": {"recognition": source("SwitchToReplay")["recognition"]},
            "TKBusyReplayTeam": {"recognition": source("IsReplay")["recognition"]},
            "TKBusyEntering": {"recognition": source("CombatEntering")["recognition"]},
            "TKIdleHome": {"recognition": source("HomeFlag")["recognition"]},
            "TKIdleProfileMenu": profile_menu(),
            "TKIdleTitle": {"recognition": source("StartGame")["recognition"]},
        }
        for name in LOGIN_REWARDS:
            observed["TKIdle" + name] = {"recognition": source(name)["recognition"]}
        for name, rule in calendar_views().items():
            observed["TKIdle" + name] = rule
        if self.can_recover_analysis_result:
            observed["TKIdleSettledAnalysis"] = analysis_result()
        probe = {"TKInspectScheduled": {"next": list(observed), "timeout": 3000}, **observed}
        _, hits = self.task("TKInspectScheduled", probe, observed)
        if not hits:
            # The official MuMu edition opens Unity on Android boot. The ADB
            # transport becomes ready before the game has rendered its title.
            age = self.adb(self.args, "-s", self.args.address, "shell", "cat", "/proc/uptime")
            try:
                uptime = float(age.stdout.split()[0]) if age.returncode == 0 else 150
            except (ValueError, IndexError):
                uptime = 150
            if 0 <= uptime < 150:
                deadline = monotonic() + min(90, 150 - uptime)
                self.emit(message="MuMu 刚刚开机，正在等待官服启动画面。")
                while not hits and monotonic() < deadline:
                    if self.stop.wait(0.6):
                        raise InterruptedError
                    current = foreground(self.args)
                    if official_sdk(current):
                        return sdk_block()
                    if not game_foreground(current):
                        break
                    _, hits = self.task("TKInspectScheduled", probe, observed)
        if any(n.startswith("TKBusy") for n in hits):
            return "检测到进行中的战斗、复现或编队，已保留玩家当前画面。"
        if not any(n.startswith("TKIdle") for n in hits):
            return "未能确认游戏停在可开始委托的空闲界面，已保留当前画面。"
        self.recover_analysis_result = "TKIdleSettledAnalysis" in hits
        return None

    def home(self, allow_title=False, scheduled_entry=False):
        # Only named sign-in/reward art and close controls are actionable on entry.
        # Unknown popups cannot flow to a generic confirm or a blind center tap.
        rewards = LOGIN_REWARDS
        buttons = ["ClosePage", "CandyCancel", "HomeButton", "BackButton"]
        # With a scheduled launch, the server can restore an unfinished fight.
        # Do not back out of any unknown restored page before reaching home.
        if scheduled_entry:
            buttons = ["CandyCancel"]
        dismiss = calendar_dismiss()
        if self.current_phase != "login" and not self.home_reconnect_attempted:
            from mumu_story import StoryUI
            dismiss["TKHomeReconnect"] = {"recognition":StoryUI(self).reward_reconnect(),
                                          "action":"Click", "max_hit":1, "post_delay":1500}
        dismiss["TKCloseLibraryOffer"] = library_offer_close()
        dismiss["TKFestivalIntroSpin"] = wheel_popup()
        # Close only the visible X of a named promotion. The login calendar
        # and confirmed reward receipts take priority over this fallback.
        dismiss["TKCloseLoginOffer"] = {
            **together("ClosePage", ocr("限时礼包|活动公告|立即充值|充值购买|付费解锁|活动预告|限时招募|前往活动|前往参与")),
            "action": "Click", "max_hit": 3, "post_delay": 800,
        }
        next_nodes = (["[JumpBack]" + name for name in [*rewards, *dismiss]] + ["TKHome"]
                      + ["[JumpBack]" + name for name in buttons])
        if allow_title:
            next_nodes.append("[JumpBack]StartGame")
        overrides = {**dismiss, "TKToHome": {"next": next_nodes, "timeout": 90000 if allow_title or scheduled_entry else 20000},
                     "TKHome": {"recognition": self.resource.get_node_data("HomeFlag")["recognition"]}}
        if scheduled_entry:
            next_nodes.insert(0, "[JumpBack]TKLeaveProfileMenu")
            overrides["TKLeaveProfileMenu"] = {
                **profile_menu(), "action": "Click", "max_hit": 2, "post_delay": 900,
            }
        for name in [*rewards, *buttons, "StartGame"]:
            overrides[name] = {"next": [], "max_hit": 5, "post_delay": 850}
        observed = ["TKHome", "TKCloseCalendar", *rewards]
        if "TKHomeReconnect" in dismiss:
            observed.append("TKHomeReconnect")
        _, hits = self.task("TKToHome", overrides, observed)
        if "TKHomeReconnect" in hits:
            self.home_reconnect_attempted = True
            self.emit(message="已尝试重新连接游戏。" + ("已核实回到首页，继续检查剩余奖励。" if "TKHome" in hits else "游戏首页仍待核实。"))
        self.calendar_dismissed |= "TKCloseCalendar" in hits
        return "TKHome" in hits, bool(hits.intersection(rewards))

    def home_uid(self):
        pattern = r"^[Ii][Dd]\s*[:：]\s*([0-9]{6,12})$"
        marker = {"recognition": self.resource.get_node_data("HomeFlag")["recognition"]}
        route = {"TKReadIdentity": {"next":["TKIdentityHome"], "timeout":800},
                 "TKIdentityHome": {**marker, "next":["TKIdentityUID"], "timeout":800},
                 "TKIdentityStillHome": {**marker, "next":[]}}
        readings = []
        # The full-page text detector can truncate the dim ID line. Read the
        # labelled line with two slightly different crops on separate frames.
        for roi in ([25,115,182,24], [26,116,200,24]):
            route["TKIdentityUID"] = {**ocr(pattern, roi, single=True), "next":["TKIdentityStillHome"], "timeout":800}
            _, hits = self.task("TKReadIdentity", route, ["TKIdentityUID", "TKIdentityStillHome"])
            if len(hits) != 2:
                return None
            results = self.tasker.get_latest_node("TKIdentityUID").recognition.filtered_results
            if len(results) != 1 or results[0].score < .90:
                return None
            match = re.fullmatch(pattern, results[0].text.strip())
            if not match:
                return None
            readings.append(match[1])
        return readings[0] if readings[0] == readings[1] else None

    def cold_login_panel(self, account=None):
        # am start -W returns when the Android activity opens. Unity may still
        # be showing its splash screen, or the SDK may open asynchronously.
        deadline = monotonic() + 100
        source = self.resource.get_node_data
        probe = {
            "TKColdInspect": {"next": ["TKColdCalendar", "TKColdHome", "TKColdMenu", "TKColdAccount", "TKColdTitle"], "timeout": 1600},
            "TKColdCalendar": calendar_views()["TKCalendar"],
            "TKColdHome": {"recognition": source("HomeFlag")["recognition"]},
            "TKColdMenu": profile_menu(),
            "TKColdAccount": together("StartGameFlag", "AccountExitButton"),
            "TKColdTitle": {"recognition": source("StartGameFlag")["recognition"]},
        }
        for name in LOGIN_REWARDS:
            probe["TKCold" + name] = {"recognition": source(name)["recognition"]}
            probe["TKColdInspect"]["next"].insert(0, "TKCold" + name)
        entered_title = False
        calendar_attempts = 0
        reward_attempts = 0
        dismissed_calendar = dismissed_reward = False
        while monotonic() < deadline:
            current = foreground(self.args)
            if official_sdk(current):
                return
            if game_foreground(current):
                _, hits = self.task("TKColdInspect", probe, probe["TKColdInspect"]["next"])
                if official_sdk(foreground(self.args)):
                    return
                if "TKColdHome" in hits:
                    relation = account_role(account, self.home_uid())
                    if relation == "same":
                        self.calendar_dismissed |= dismissed_calendar
                        self.entry_reward_seen |= dismissed_reward
                        self.emit(message="已核对当前角色与本单账号一致，沿用登录会话。")
                        return "verified-session"
                    if relation == "other":
                        self.emit(message="已核对当前角色与本单账号不同，正在切换账号。")
                        return self.open_panel(known_entry=True)
                    raise RuntimeError("已到游戏首页，尚不能确认角色与本单账号的对应关系，已保留登录。"
                                       "如要使用眼前这个角色，请选择「沿用 MuMu 当前会话」；"
                                       "要建立账号关联，可在官服登录页执行一次密码委托。")
                if "TKColdMenu" in hits:
                    self.task("TKCloseKnownMenu", {"TKCloseKnownMenu":{"next":["TKCloseProfile"],"timeout":800},
                              "TKCloseProfile":{**profile_menu(),"action":"Click","next":[],"post_delay":700}})
                if "TKColdCalendar" in hits:
                    if calendar_attempts >= 2:
                        raise RuntimeError("已尝试关闭签到月历，游戏首页仍待核对。")
                    _, closed = self.task("TKColdDismiss", {"TKColdDismiss":{"next":["TKCloseCalendar"],"timeout":1000},
                                                "TKCloseCalendar":calendar_dismiss()["TKCloseCalendar"]}, ["TKCloseCalendar"])
                    dismissed_calendar |= "TKCloseCalendar" in closed
                    calendar_attempts += 1
                reward = next((name for name in LOGIN_REWARDS if "TKCold" + name in hits), None)
                if reward:
                    if reward_attempts >= 5:
                        raise RuntimeError("登录奖励页面仍未关闭，已保留当前登录状态。")
                    _, closed = self.task("TKColdDismissReward", {"TKColdDismissReward":{"next":[reward], "timeout":1000},
                                          reward:{"next":[], "post_delay":850}}, [reward])
                    dismissed_reward |= reward in closed
                    reward_attempts += 1
                if hits & {"TKColdTitle", "TKColdAccount"} and not entered_title:
                    # A cached title can enter the role directly; only switch from a verified home.
                    start = source("StartGame")
                    entry = {"recognition": start["recognition"], "action": start["action"], "timeout": 1500}
                    route = {"TKColdVerifyTitle": {"next": ["TKColdEnterTitle"], "timeout": 1500},
                             "TKColdEnterTitle": entry}
                    _, entered = self.task("TKColdVerifyTitle", route, ["TKColdEnterTitle"])
                    entered_title = "TKColdEnterTitle" in entered
            if self.stop.wait(0.6):
                raise InterruptedError
        raise RuntimeError("官服已启动，但未能在启动画面后确认登录页或可切换账号的界面。")

    def open_panel(self, known_entry=False):
        # From the home screen, Settings → Account → Return to login. The title
        # also exposes an SDK account exit button. Stop before choosing any row.
        panel = {"recognition": self.resource.get_node_data("SwitchAccountMainFlag")["recognition"]}
        dismiss = calendar_dismiss()
        overrides = {**dismiss,
            "TKSwitch": {"next": [*("[JumpBack]" + name for name in dismiss),
                                  "StartGameFlag", "MainMenuFlag", "[JumpBack]MainMenuEntry",
                                  "[JumpBack]HomeButton", "[JumpBack]BackButton"], "timeout": 12000},
            "SettingEntry": {"next": ["StartGameFlag", "[JumpBack]AccountExitConfirm",
                                      "[JumpBack]AccountExit", "[JumpBack]AccountSettingEnter"],
                             "timeout": 12000},
            "StartGameFlag": {"next": ["TKAccountPanel", "AccountExitButton"], "timeout": 6000},
            "AccountExitButton": {"next": ["TKAccountPanel", "AccountExitButtonConfirm"], "timeout": 4000},
            "AccountExitButtonConfirm": {"next": [], "post_delay": 1000}, "TKAccountPanel": panel,
        }
        if known_entry:
            # Cold recovery may observe a transient SDK over an active game.
            # Reconfirm the home flag on the same frame as the menu button and
            # never use generic navigation to leave an unrecognized screen.
            overrides["TKSwitch"]["next"] = ["StartGameFlag", "MainMenuFlag", "[JumpBack]TKColdOpenMenu"]
            overrides["TKColdOpenMenu"] = {**together("MainMenuEntry","HomeFlag"), "action":"Click", "post_delay":800}
        self.task("TKSwitch", overrides)
        # A click or a title screen alone cannot confirm an SDK logout.
        for _ in range(6):
            state = self.adb(self.args, "-s", self.args.address, "shell", "dumpsys", "activity", "activities")
            if any(self.package + "/" in line and "AccountControllerActivity" in line
                   for line in state.stdout.splitlines() if "ResumedActivity" in line):
                return True
            if self.stop.wait(0.5):
                raise InterruptedError
        raise RuntimeError("未确认返回官服账号登录页。")

    def read_free_balance(self, free_task):
        stage = picture("analysis07", [1040, 44, 165, 107])
        counter = picture("free-counter", [1010, 8, 255, 68])
        ticket = picture("ticket", [865, 564, 103, 100])
        labels = ["TKFree2", "TKFree1", "TKFree0", "TKPaidAnalysis"]
        entry, base = free_task if free_task is not None else ("TKReadVisibleTickets", {})
        dispatch = "ReadyForAction" if free_task is not None else entry
        overrides = {**base, dispatch: {"action": "DoNothing", "next": labels + ["TKUnverifiedFree"], "timeout": 3000},
                     "TKUnverifiedFree": stage,
                     "TKPaidAnalysis": together(stage, picture("stamina-cost", [865, 564, 103, 100]))}
        for n in (0, 1, 2):
            gates = [stage, counter, ticket_number(n)]
            if n:
                gates.append(ticket)
            overrides[f"TKFree{n}"] = together(*gates)
        _, hits = self.task(entry, overrides, labels)
        if len(hits) != 1:
            return None
        hit = hits.pop()
        return 0 if hit == "TKPaidAnalysis" else int(hit[-1])

    def free_window_open(self):
        now = datetime.now(BEIJING)
        # Do not issue a challenge while the client's 04:00 reset is imminent.
        # The check is repeated after preparing the single replay.
        return game_day(now) == self.day and not (now.hour == 3 and now.minute == 59 and now.second >= 45)

    def win_one_free(self, balance):
        if not self.free_window_open():
            return False
        stage = picture("analysis07", [1040, 44, 165, 107])
        ticket = picture("ticket", [865, 564, 103, 100])
        counter = picture("free-counter", [1010, 8, 255, 68])
        single = together("FlagInStartReplay", ocr("^[1１]$", [844, 646, 16, 22], single=True))
        # Start from a recognition-only dispatch. Direct post_task entry actions
        # can run without recognition in MaaFramework.
        prep = {"TKPrepareAnalysis": {"next": ["TKEnterAnalysis"], "timeout": 3000},
                "TKEnterAnalysis": {**together("PsychubeReadyForAction", stage, ticket, counter,
                                        ticket_number(balance)),
                                    "action": "Click", "max_hit": 1, "post_delay": 1000,
                                    "next": ["IsReplay", "[JumpBack]SwitchToReplay"], "timeout": 8000},
                "IsReplay": {"next": ["SwitchCombatTimes"]},
                "SwitchCombatTimes": {"action": {"param": {"custom_action_param": {"times": 1}}},
                                      "next": ["TKFreeSingle"], "timeout": 6500},
                "TKFreeSingle": single}
        _, hit = self.task("TKPrepareAnalysis", prep, ["TKFreeSingle"])
        if not hit or not self.free_window_open():
            return False
        fight = {"TKDispatchOne": {"next": ["TKFreeReplay"], "timeout": 2000},
                 "TKFreeReplay": {**single, "action": "Click", "max_hit": 1,
                                  "next": ["TKFreeVictory", "[JumpBack]ReplayingNoNext",
                                           "[JumpBack]CombatEntering"], "timeout": 150000},
                 # Stock PsychubeVictory also matches “战斗”, which can appear on
                 # failure screens. Stage VII and x1 have already been checked.
                 "TKFreeVictory": ocr(r"胜\s*利", [678, 10, 473, 240])}
        with self.battle_playback():
            _, hit = self.task("TKDispatchOne", fight, ["TKFreeVictory"])
        return "TKFreeVictory" in hit

    def leave_analysis_result(self):
        finished = {
            "TKReturnedAnalysisTeam": together("HomeButton", ocr("复现准备中|阵容不可更改", [724,72,360,68]),
                                               ocr("击败全部敌人", [64,125,221,62])),
            "TKReturnedAnalysisStage": together(picture("analysis07", [1040,44,165,107]), "PsychubeReadyForAction"),
            "TKReturnedAnalysisHome": {"recognition": self.resource.get_node_data("HomeFlag")["recognition"]},
        }
        route = {"TKCloseAnalysisResult": {"next":[*finished, "[JumpBack]TKDismissSettledAnalysis"], "timeout":22000},
                 "TKDismissSettledAnalysis": {**analysis_result(), "action":"Click", "post_delay":1400, "max_hit":3},
                 **finished}
        _, hit = self.task("TKCloseAnalysisResult", route, finished)
        return bool(hit)

    def free_analysis(self, free_task, limit, expected=None):
        self.phase("freeAnalysis", "running", "正在读取意志解析 07 券数，按北京时间每日 04:00 刷新。")
        while True:
            if game_day() != self.day:
                self.free_remaining = None
                self.phase("freeAnalysis", "unverified", "执行期间跨过 04:00，本单停止动用免费次数。")
                return
            balance = self.read_free_balance(free_task)
            self.free_remaining = balance if game_day() == self.day else None
            if self.free_remaining is None:
                self.phase("freeAnalysis", "unverified", "未确认本游戏日意志解析 07 剩余免费次数。")
                return
            if self.free_before is None:
                self.free_before = balance
            if expected is not None and balance != expected:
                self.phase("freeAnalysis", "unverified", "券数变化与本单胜利结算不符，已停止追加挑战。")
                return
            if balance == 0 or self.free == limit:
                self.phase("freeAnalysis", "done" if self.free else "skipped",
                           f"开始时剩余 {self.free_before} 次，本单胜利 {self.free} 次，现余 {balance} 次。")
                return
            self.free_remaining = None  # A failed transition may already have used the ticket.
            self.free_uncertain_entry = True
            self.phase("freeAnalysis", "running", f"已确认剩余 {balance} 券，准备核实一次单次挑战。")
            if not self.win_one_free(balance):
                remaining = self.read_free_balance(None) if game_day() == self.day else None
                self.free_remaining = remaining
                balance_note = f"入场前确认 {balance} 券，现余 {remaining} 券。" if remaining is not None else "剩余券数待核对。"
                self.phase("freeAnalysis", "unverified", balance_note + f"本单已核实胜利 {self.free} 次，此次胜负待核实，已保留现场。")
                return False
            self.free += 1
            self.free_uncertain_entry = False
            expected = balance - 1
            self.phase("freeAnalysis", "running", f"意志解析 07 已胜利 {self.free} 次，复核剩余券数。")
            if not self.leave_analysis_result() or not self.home()[0]:
                self.phase("freeAnalysis", "unverified", "未返回主界面，无法复核剩余券数。")
                return False

    def rotate_materials(self, targets, preset, run_one):
        self.material_results = [{**target, "completed": 0, "state": "ready"} for target in targets]
        active = self.material_results[:]
        cap = preset["count"]
        while active and self.material < cap:
            for item in active[:]:
                if self.material == cap:
                    break
                if not self.home()[0]:
                    self.phase("material", "unverified", "未返回主界面，已暂停轮刷。")
                    return
                item["state"] = "running"
                self.phase("material", "running", f"正在单次复现 {item['stage']}，轮刷共已结算 {self.material} 次。")
                outcome = run_one(item)
                if outcome == "won":
                    item["completed"] += 1
                    self.material += 1
                    item["state"] = "done"
                elif outcome in ("insufficient", "locked"):
                    item["state"] = outcome
                    active.remove(item)
                else:
                    # An uncertain settlement must not lead to a duplicate attempt.
                    item["state"] = "unverified"
                    self.phase("material", "unverified", f"{item['stage']} 结算未确认，已暂停轮刷。")
                    return
        locked = [r["stage"] for r in self.material_results if r["state"] == "locked"]
        summary = f"材料合计结算 {self.material} 次。"
        if locked:
            summary += "未开放或未解锁的关卡为 " + "、".join(locked) + "。"
        if self.material < cap and not active:
            summary += "剩余目标已达到活性或开放条件限制。"
        status = "done" if self.material else "skipped"
        if locked or (preset.get("budget") != "all" and self.material < cap):
            status = "unverified"
        self.phase("material", status, summary)

    def wilderness(self):
        self.phase("wilderness", "running", "正在检查荒原古厅和魔精公司已完成的产出。")
        menu = self.resource.get_node_data("FlagInWilderness_rec")["recognition"]
        hall = self.resource.get_node_data("AncientHallFlag")["recognition"]
        # Avoid the upstream general dispatcher: its other branches can deliver
        # orders, refill production queues, or assign critters.
        main = {"TKEnterWilderness": {"next": ["TKInWilderness","TKOpenWilderness","EnterWilderness"],
                                      "timeout": 8000},
                "TKOpenWilderness": {**together(ocr("不休荒原", [900,382,201,95]), "HomeFlag"),
                                     "action":"Click","post_delay":1400,"next":["TKInWilderness"],"timeout":15000},
                "EnterWilderness":{"next":["TKInWilderness"],"post_delay":1400,"timeout":15000},
                "TKInWilderness": {"recognition": menu}}
        _, found = self.task("TKEnterWilderness", main, ["TKInWilderness"])
        if not found:
            self.phase("wilderness", "unverified", "未识别到荒原入口。")
            return
        # Collecting from the hall opens that building's own screen. Verify it
        # before navigating back through the map to collect from the other one.
        building_detail = together(ocr("微尘钟楼|利齿市集", [53, 632, 217, 53]),
                                   ocr("创造中|制造中|生产中", [943, 316, 150, 288]))
        map_hall = together(ocr(r"^荒原古[厅厂]$", [120, 68, 1010, 500]),
                            ocr("好梦井|魔精公司", [0, 630, 267, 86]))
        ancient = {
            "TKLocateHall": {"next": ["TKAtHall", "TKOpenMapHall", "EnterAncientHall", "[JumpBack]TKLeaveBuilding"], "timeout": 11000},
            "TKLeaveBuilding": {**together("BackButton", building_detail), "action": "Click", "post_delay": 850},
            # The locator text spans the right screen edge. A tap at x=1256
            # left the map on the live run; x=1199 was verified on this same UI.
            "EnterAncientHall": {"action": {"type": "Click", "param": {"target": [1199, 146, 2, 2],
                                                                      "target_offset": [0, 0, 0, 0]}},
                                 "next": ["TKAtHall", "TKOpenMapHall", "[JumpBack]ClickAncientHall"],
                                 "timeout": 11000, "on_error": []},
            "TKOpenMapHall": {**map_hall, "action": "Click", "next": ["TKAtHall"], "timeout": 11000},
            "TKAtHall": {"recognition": hall},
        }
        hall_results = []
        relocated = False
        for building, reward, y in [("微尘钟楼", "微尘", 160), ("利齿市集", "利齿子儿", 355)]:
            _, at_hall = self.task("TKLocateHall", ancient, ["TKAtHall"])
            if not at_hall and not relocated:
                relocated = True
                # Retry navigation only, before issuing this building's collect action.
                if self.home()[0] and self.task("TKEnterWilderness", main, ["TKInWilderness"])[1]:
                    _, at_hall = self.task("TKLocateHall", ancient, ["TKAtHall"])
            if not at_hall:
                hall_results.append(f"{building}未核实（未进入古厅，未发起收取）")
                continue
            row = ocr(building, [835, y - 52, 252, 44])
            progress = [1018, y, 65, 116]
            positive = ocr(r"^(?:100|[1-9][0-9]?)\s*[%％]$", progress)
            empty = together(hall, row, ocr(r"^0\s*[%％]$", progress), {**positive, "inverse": True})
            nodes = {
                "TKCheckBuilding": {"next": ["TKGatherBuilding", "TKBuildingEmpty"], "timeout": 5500},
                "TKGatherBuilding": {**together(ocr("收取", [1100, y + 2, 121, 96]), hall, row, positive),
                                     "action": "Click", "post_delay": 250, "timeout": 7000,
                                     "next": ["TKBuildingToast", "TKBuildingReset", "TKBuildingEmpty"]},
                "TKBuildingToast": ocr(reward + r"\s*[+＋]\s*[0-9]+", [995, 77, 283, 89]),
                "TKBuildingReset": together(ocr(building, [53, 632, 217, 53]), building_detail,
                                            ocr(r"^0\s*[%％]$", [1196, 317, 62, 303])),
                "TKBuildingEmpty": empty,
            }
            _, hits = self.task("TKCheckBuilding", nodes, ["TKGatherBuilding", "TKBuildingToast",
                                                          "TKBuildingReset", "TKBuildingEmpty"])
            if "TKBuildingToast" in hits:
                received = self.tasker.get_latest_node("TKBuildingToast").recognition.best_result.text
                hall_results.append(f"{building}已收取（{received}）")
            elif "TKGatherBuilding" in hits and hits & {"TKBuildingReset", "TKBuildingEmpty"}:
                hall_results.append(f"{building}已收取，进度已归零")
            elif "TKBuildingEmpty" in hits:
                hall_results.append(f"{building}暂无可收产出")
            else:
                hall_results.append(f"{building}未核实")
        hall_ok = all("未核实" not in line for line in hall_results)
        hall_text = "，".join(hall_results)
        factory = {
            "TKFactory": {"next": ["TKCompanyMenu", "[JumpBack]BackButtonWithDelay"], "timeout": 6500},
            "TKCompanyMenu": {"recognition": menu, "next": ["EnterProduct", "[JumpBack]ExpandProduct",
                                                            "WildernessCompanyUnavailable"], "timeout": 6000},
            "EnterProduct": {"next": ["CollectProduct", "TKNoProduct"], "timeout": 6000},
            "CollectProduct": {"next": ["TKProductAward"], "timeout": 6000, "max_hit": 1},
            "TKProductAward": {"recognition": self.resource.get_node_data("ExitCollectProductAwards")["recognition"],
                               "action": self.resource.get_node_data("ExitCollectProductAwards")["action"]},
            # Official production panel displays the assign control when no
            # completed output remains. This node only observes it.
            "TKNoProduct": {"recognition": self.resource.get_node_data("AutoAssignCritters")["recognition"]},
            "BackButtonWithDelay": {"next": [], "max_hit": 2},
        }
        _, hits = self.task("TKFactory", factory, ["TKProductAward", "TKNoProduct", "WildernessCompanyUnavailable"])
        if "TKProductAward" in hits:
            factory_text = "生产线已确认收取奖励"
        elif "TKNoProduct" in hits:
            factory_text = "生产线暂无可收产出"
        elif "WildernessCompanyUnavailable" in hits:
            factory_text = "魔精公司尚未开放"
        else:
            factory_text = "生产线领取结果未核实"
        self.phase("wilderness", "done" if hall_ok and hits else "unverified", f"{hall_text}，{factory_text}。")

    def dream_weekly(self):
        from mumu_limbo import LimboUI, both, text_node
        ui = LimboUI(self)
        self.phase("dreamWeekly", "running", "正在检查人工梦游的浅眠域训练报告。")
        report = both(text_node("浅眠域训练报告", [350,60,580,125]),
                      text_node("报告总览|本周测验任务已刷新", [85,152,573,291]))
        claim = both(ui.source("ArtificialSleepwalkingAwards"), report)
        label = both(text_node("^全部领取$", [937,463,214,189]), report)
        hub = both(ui.source("BackButton"), ui.source("LimboEntry"))
        notice = both(text_node("点击空白关闭", [480,608,322,95]),
                      text_node("[醒深]梦域装置提示|深眠域装置提示", [380,46,556,115]),
                      text_node("本期规则|酬劳预览"))
        views = {"Report":report, "Notice":notice, "Hub":hub}
        def read_page(timeout):
            state = ui.match(views, timeout)
            for _ in range(2):
                if state != "Notice" or not ui.do(notice, delay=900):
                    break
                state = ui.match(views, 4500)
            return state
        state = read_page(600)
        if not state:
            if (ui.do(both(ui.source("EnterTheShow"),ui.source("HomeFlag")), delay=1200)
                    and ui.do(ui.source("ArtificialSleepwalking"),delay=1500)):
                state = read_page(8000)
        paid = False
        attempted = False
        if state == "Report":
            actions = {"Claim":claim, "Label":label}
            hit = ui.match(actions, 7000)
            if hit and ui.do(actions[hit], delay=350):
                attempted = True
                award = ui.source("ObtainedAwards")
                if ui.match({"Payout":award}, 6500):
                    self.phase("dreamWeekly", "running", "已看到浅眠域周奖的获得物品弹窗。")
                    paid = ui.do(award, delay=900)
                state = read_page(4000)
                if state == "Report" and paid:
                    close = both(text_node("点击空白关闭", [496,601,281,95]), report)
                    if ui.do(close, delay=900):
                        state = read_page(4500)
        if state == "Hub" and self.home()[0] and (not attempted or paid):
            self.phase("dreamWeekly", "done" if paid else "skipped",
                       "已领取本周浅眠域报告奖励，核对发奖后返回首页。" if paid else
                       "已进入人工梦游总览，本次未出现待领取周报，已返回首页。")
        else:
            self.phase("dreamWeekly", "unverified", "已看到周奖发奖，退出状态待核实。" if paid else
                       "人工梦游周报或领取结果待核实。")

    def mailbox(self):
        self.phase("mailbox", "running", "正在检查邮箱附件。")
        def visit(nodes, timeout=4500):
            route = {"TKMailboxStep": {"next": list(nodes), "timeout": timeout}, **nodes}
            return self.task("TKMailboxStep", route, nodes)[1]

        panel = together("BackButton", ocr("邮件数量|未读邮件|还没收到邮件|^删除已读$"))
        entry = ocr(r"^邮\s*件$", [30, 140, 108, 100])
        # The home envelope can have no badge. Its localized text remains visible.
        navigate = visit({"TKMailPanel": panel, "TKMailOpen": {
            **together(entry, "HomeFlag"), "action": "Click", "post_delay": 700,
            "next": ["TKMailPanel"], "timeout": 6500}})
        if "TKMailPanel" not in navigate:
            self.phase("mailbox", "unverified", "邮箱入口或邮箱页面未能核实。")
            return

        def unread():
            # Attachment-bearing messages become read only after claiming.
            # The client also counts ordinary notices here. This value never
            # represents the number of attachments or awarded items.
            probes = {"TKMailEmpty": together(ocr("还没收到邮件"), panel),
                      "TKMailUnread": ocr(r"^未读邮件\s*[:：]?\s*\d{0,3}$")}
            hit = visit(probes)
            if "TKMailEmpty" in hit:
                return 0
            if "TKMailUnread" not in hit:
                return None
            rows = self.tasker.get_latest_node("TKMailUnread").recognition.filtered_results
            if len(rows) != 1 or rows[0].score < .85:
                return None
            inline = re.fullmatch(r"未读邮件\s*[:：]?\s*(\d{1,3})", rows[0].text.strip())
            if inline:
                return int(inline[1])
            x, y, w, h = rows[0].box
            left, top = x + w, max(0, y - 3)
            roi = [left, top, min(74, 1280-left), min(h+6, 720-top)]
            if min(roi[2:]) <= 0 or not visit({"TKMailUnreadNumber": ocr(r"^\d{1,3}$", roi)}):
                return None
            numbers = self.tasker.get_latest_node("TKMailUnreadNumber").recognition.filtered_results
            if len(numbers) == 1 and numbers[0].score >= .85 and re.fullmatch(r"\d{1,3}", numbers[0].text.strip()):
                return int(numbers[0].text)
            return None

        before = unread()
        if before == 0:
            self.phase("mailbox", "skipped", "邮箱已核对，无待领取附件。")
            return
        claim = together("CollectMailAwards", panel)
        if not visit({"TKMailCollect": {**claim, "action":"Click", "post_delay":250}}):
            self.phase("mailbox", "unverified", "未能确认邮箱的「全部领取」按钮。")
            return
        # One batch action per visit. A missed response must never cause the
        # close button or an adjacent delete/jump/renew control to be clicked.
        received = bool(visit({"TKMailAward": {
            "recognition":self.resource.get_node_data("ObtainedAwards")["recognition"],
            "action":"Click", "post_delay":650}}, 5500))
        after = unread() if visit({"TKMailPanel":panel}) else None
        if after == 0:
            if received:
                self.phase("mailbox", "done", "已核对邮箱附件发奖弹窗，剩余未读邮件 0 封。")
            else:
                self.phase("mailbox", "done", "批量处理后剩余未读邮件 0 封，已核对无待领附件；未见物品发奖弹窗。")
        else:
            status = "已看到邮箱发奖弹窗。" if received else "已点击全部领取，附件发奖待核实。"
            remaining = f"仍有 {after} 封未读邮件。" if after is not None else "剩余附件状态待核实。"
            self.phase("mailbox", "unverified", status + remaining)

    def task_awards(self, needed=None):
        pages = {"dailyTasks": "每日活跃", "weeklyTasks": "每周活跃"}
        tab_rois = {"dailyTasks": [710, 36, 263, 58], "weeklyTasks": [973, 36, 267, 58]}
        tabs = {key: ocr(title, tab_rois[key]) for key, title in pages.items()}
        panel = together(*tabs.values())

        def visit(entry, nodes, timeout=4500):
            overrides = {entry: {"next": list(nodes), "timeout": timeout}, **nodes}
            return self.task(entry, overrides, nodes)[1]

        def select(key):
            hit = visit("TKSelectActivePeriod", {"TKSwitchActivePeriod": {
                **together(tabs[key], panel), "action": "Click", "post_delay": 750}})
            return bool(hit and visit("TKCheckTaskTabs", {"TKTaskTabs": selected[key]}))

        # Both tabs are visible. Only the current one has the orange background.
        selected = {key: together(panel, {"recognition": {"type": "ColorMatch", "param": {
            "method": 4, "roi": roi, "lower": [164, 66, 22], "upper": [235, 132, 84], "count": 700,
        }}}) for key, roi in tab_rois.items()}

        # A home-screen red dot is not a receipt. Enter even when it is absent.
        home = {"recognition": self.resource.get_node_data("HomeFlag")["recognition"]}
        entry = together(ocr("^任务$", [33, 260, 110, 57]), home)
        found = visit("TKEnterTaskList", {"TKTaskListOpen": panel, "TKTaskListButton": {
            **entry, "action": "Click", "post_delay": 900, "next": ["TKTaskListOpen"], "timeout": 5000}})
        for key, title in pages.items():
            if needed is not None and key not in needed:
                continue
            receipts = 0
            status = "unverified"
            msg = "未确认激活的页签。"
            for _ in range(12):
                if "TKTaskListOpen" not in found or not select(key):
                    break
                claim_button = {"recognition": {"type": "Or", "param": {"any_of": [
                    "Sub_CollectDailyAwards", ocr("^(一键领取|全部领取|领取)$", [1040, 66, 233, 180]),
                ]}}}
                claim = together(claim_button, selected[key])
                complete = together(ocr("已领取全部奖励", [124, 329, 296, 83]), selected[key])
                empty = together(selected[key], ocr("已完成|前往|进行中|剩余时间",
                                            [35, 95, 1220, 590]))
                # A positive page marker is required even when no claim button matched.
                # The second observation after a short pause excludes a loading frame.
                check = {"TKActivityComplete": complete, "TKActivityClaim": claim, "TKActivityIdle": empty}
                hits = visit("TKReadActivityReward", check)
                if "TKActivityIdle" in hits:
                    if self.stop.wait(0.45):
                        raise InterruptedError
                    hits = visit("TKReadActivityReward", check)
                if "TKActivityComplete" in hits:
                    status = "done" if receipts else "skipped"
                    msg = "游戏显示「已领取全部奖励」。"
                    break
                if "TKActivityIdle" in hits:
                    status = "done" if receipts else "skipped"
                    msg = "已核对页内状态，暂无可领取按钮。"
                    break
                if "TKActivityClaim" not in hits:
                    msg = "未能确认页内的奖励状态。"
                    break
                claim_nodes = {"TKActivityClaimClick": {**claim, "action": "Click",
                               "post_delay": 550, "next": ["TKActivityPayout"], "timeout": 4500},
                               "TKActivityPayout": {
                                   "recognition": self.resource.get_node_data("ObtainedAwards")["recognition"],
                                   "action": "Click", "post_delay": 700}}
                # The payout marker is reachable only after a click on this tab.
                overrides = {"TKClaimActivityReward": {"next": ["TKActivityClaimClick"], "timeout": 1200},
                             **claim_nodes}
                _, paid = self.task("TKClaimActivityReward", overrides, claim_nodes)
                if not {"TKActivityClaimClick", "TKActivityPayout"} <= paid:
                    msg = "未确认领取后的发奖弹窗，已停止重复点击。"
                    break
                receipts += 1
                self.phase(key, "running", f"{title}已核对 {receipts} 次发奖弹窗。")
            else:
                msg = "领取操作达到本页上限，剩余奖励待核实。"
            self.phase(key, status, f"{title}已核对 {receipts} 次发奖弹窗。{msg}")

    def revelry(self):
        from mumu_limbo import LimboUI, both, text_node
        ui = LimboUI(self)
        self.phase("revelry","running","正在检查活动页的吼吼狂欢夜任务。")
        entry = self.resource.get_node_data("AwardBox")
        title = text_node("吼吼狂欢夜", [20,130,183,432])
        page = both(title,text_node("额外分贝放送中",[650,152,518,56]))
        if ui.do(both(entry["recognition"],ui.source("HomeFlag")),entry["action"],1200):
            if ui.match({"Page":page},700) or (ui.do(title,delay=1050) and ui.match({"Page":page},3500)):
                self.collect_revelry()
                return
        self.phase("revelry","unverified","未能核实吼吼狂欢夜活动页。")

    def collect_revelry(self):
        """Check only the right-hand free task buttons on the Roar Revelry page."""
        page = together(ocr("吼吼狂欢夜", [6, 224, 178, 60]), ocr("额外分贝放送中", [650, 152, 518, 56]))
        claim = together(ocr("^领取$", [1162, 210, 91, 370]), page)
        pending = together(ocr("进行中|前往", [1162, 210, 91, 370]), page)
        red = {"recognition": {"type": "ColorMatch", "param": {"roi": [174, 214, 19, 21], "method": 4,
               "lower": [145, 25, 15], "upper": [245, 100, 75], "count": 65}}}

        def score(after_click=False):
            detect = ["TKRevelryLevel"]
            nodes = {"TKRevelryScoreRead": {"next": detect, "timeout": 4400 if after_click else 2200},
                     "TKRevelryLevel": {**ocr(r"^\d{1,3}$", [705, 622, 66, 46], single=True),
                                        "next": ["TKRevelryPoints"], "timeout": 1000},
                     "TKRevelryPoints": ocr(r"^\d+\s*/\s*1000$", [800, 641, 112, 29], single=True)}
            if after_click:
                # On this event the award overlay can arrive after the task list
                # already reappeared. Clear it only after this order's take action.
                detect.insert(0, "[JumpBack]TKLateRevelryPayout")
                nodes["TKLateRevelryPayout"] = {"recognition": self.resource.get_node_data("ObtainedAwards")["recognition"],
                                               "action": "Click", "post_delay": 850, "max_hit": 1}
            _, hits = self.task("TKRevelryScoreRead", nodes, list(nodes)[1:])
            paid = "TKLateRevelryPayout" in hits
            if {"TKRevelryLevel", "TKRevelryPoints"} <= hits:
                level = self.tasker.get_latest_node("TKRevelryLevel").recognition.best_result.text
                points = self.tasker.get_latest_node("TKRevelryPoints").recognition.best_result.text
                return int(level) * 1000 + int(points.split("/")[0]), paid
            return None, paid

        claimed = increase = 0
        for _ in range(16):
            nodes = {"TKRevelryInspect": {"next": ["TKRevelryClaim", "TKRevelryRed", "TKRevelryPending"], "timeout": 2500},
                     "TKRevelryClaim": claim, "TKRevelryRed": together(red, page), "TKRevelryPending": pending}
            _, hits = self.task("TKRevelryInspect", nodes, list(nodes)[1:])
            if "TKRevelryPending" in hits:
                state = "done" if claimed else "skipped"
                details = f"本次领取 {claimed} 项，已核对分贝增加 {increase}；" if claimed else ""
                self.phase("revelry", state, f"吼吼狂欢夜：{details}可见任务显示进行中或前往，入口无红点。")
                return
            if "TKRevelryClaim" not in hits:
                break
            before, _ = score()
            click = {"TKRevelrySubmit": {"next": ["TKRevelryTake"], "timeout": 1500},
                     "TKRevelryTake": {**claim, "action": "Click", "max_hit": 1, "post_delay": 650,
                                       "next": ["TKRevelryPayout", "TKRevelryReturned"], "timeout": 4500},
                     "TKRevelryPayout": {"recognition": self.resource.get_node_data("ObtainedAwards")["recognition"],
                                         "action": "Click", "post_delay": 800},
                     "TKRevelryReturned": page}
            _, result = self.task("TKRevelrySubmit", click, list(click)[1:])
            if "TKRevelryTake" not in result:
                break
            paid = "TKRevelryPayout" in result
            delta = 0
            for _ in range(3):
                after, late = score(after_click=True)
                paid |= late
                if before is not None and after is not None:
                    delta = after - before
                    if delta > 0:
                        break
            if delta <= 0 and not paid:
                break
            increase += max(delta, 0)
            claimed += 1
            self.phase("revelry", "running", f"吼吼狂欢夜已核对 {claimed} 次发奖，分贝实增 {increase}。")
        self.phase("revelry", "unverified", f"吼吼狂欢夜已核对 {claimed} 次发奖，分贝实增 {increase}，剩余任务待核实。")

    def focus_collected(self):
        # Match the green checks on every visible earned cell, including the
        # current level, while the only bottom-right action is the paid unlock.
        nodes = {"TKFocusProgress": {"next": ["TKBPLevel"], "timeout": 1600},
                 "TKBPLevel": {**ocr(r"^\d{1,3}$", [453, 130, 65, 54], single=True),
                               "next": ["TKBPColumns"], "timeout": 1600},
                 "TKBPColumns": ocr(r"^\s*\d{1,3}\s*级$", [507, 198, 604, 48])}
        _, hits = self.task("TKFocusProgress", nodes, ["TKBPLevel", "TKBPColumns"])
        if len(hits) != 2:
            return None
        level = int(self.tasker.get_latest_node("TKBPLevel").recognition.best_result.text)
        columns = self.tasker.get_latest_node("TKBPColumns").recognition.filtered_results
        earned = {int(r.text.strip()[:-1]): r.box for r in columns if int(r.text.strip()[:-1]) <= level}
        if level not in earned or set(earned) != set(range(min(earned), level + 1)):
            return None
        checks = [ocr("普通吼吼光碟", [365, 278, 139, 90]), ocr("解锁典藏光碟", [995, 635, 228, 67])]
        for x, _, width, _ in earned.values():
            center = x + width // 2
            checks.append({"recognition": {"type": "ColorMatch", "param": {"method": 40,
                "roi": [center - 18, 279, 45, 40], "lower": [35, 21, 125], "upper": [90, 195, 255], "count": 100}}})
            checks.append({"recognition": {"type": "TemplateMatch", "param": {"template": "focus-collected.png",
                "green_mask": True, "threshold": 0.84, "method": 3, "roi": [x + width // 2 - 37, 262, 80, 77]}}})
        _, hits = self.task("TKVerifyFreeTrack", {"TKVerifyFreeTrack": {"next": ["TKAllCellsTaken"], "timeout": 1700},
                            "TKAllCellsTaken": together(*checks)}, ["TKAllCellsTaken"])
        return (min(earned), level) if hits else None

    def collect_tab(self, phase, title, roi, color_roi):
        """A tab can only claim its bottom-right white button while selected."""
        tab = ocr(title, roi)
        active = {"recognition": {"type": "ColorMatch", "param": {
            "roi": color_roi, "method": 4, "lower": [169, 68, 27],
            "upper": [235, 130, 79], "count": 12,
        }}}
        white = {"recognition": {"type": "ColorMatch", "param": {
            "roi": [1203, 662, 15, 15], "method": 4, "lower": [240, 240, 240],
            "upper": [255, 255, 255], "count": 75,
        }}}
        overrides = {
            "TKVisitTab": {"next": ["TKActiveTab", "TKSelectTab", "[JumpBack]ObtainedAwards",
                                    "[JumpBack]JukeboxExitPurchase"], "timeout": 6500},
            "TKSelectTab": {**tab, "action": "Click", "max_hit": 1, "post_delay": 800,
                            "next": ["TKActiveTab"], "timeout": 4000},
            "TKActiveTab": {**together(tab, active), "next": ["TKClaimWhite", "TKNoWhite"], "timeout": 4500},
            "TKClaimWhite": {**together("Sub_CollectJukebox", tab, active, white), "action": "Click",
                             "max_hit": 1, "post_delay": 650, "timeout": 5500,
                             "next": ["JukeboxExitPurchase", "TKTabReceipt", "TKNoWhite"]},
            "JukeboxExitPurchase": {"next": []},
            "TKTabReceipt": {"recognition": self.resource.get_node_data("ObtainedAwards")["recognition"],
                             "action": "Click", "post_delay": 800},
            # The disabled button retains its label; a transient screen missing
            # the entire claim control does not establish that rewards are empty.
            "TKNoWhite": together(tab, active, "Sub_CollectJukebox", {"recognition": {
                "type": "ColorMatch", "param": {"roi": [1203, 662, 15, 15], "method": 4,
                "lower": [55, 55, 55], "upper": [209, 209, 209], "count": 125}}}),
        }
        if phase == "jukebox":
            # After claiming, the paid unlock expands into the former claim-all
            # slot. Merely seeing that label elsewhere on the page proves nothing.
            overrides["TKJukeboxNoClaimSlot"] = together(
                tab, active, ocr("日记", [445, 191, 141, 63]), ocr("周报", [728, 191, 154, 63]),
                ocr("公约", [1025, 191, 142, 63]), ocr("解锁典藏光碟", [990, 635, 232, 68]))
            for name in ("TKActiveTab", "TKClaimWhite"):
                overrides[name]["next"].append("TKJukeboxNoClaimSlot")
        else:
            overrides["TKFreeTrackOnly"] = together(tab, active, ocr("普通吼吼光碟", [365, 278, 139, 90]),
                                                    ocr("解锁典藏光碟", [995, 635, 228, 67]))
            overrides["TKActiveTab"]["next"].append("TKFreeTrackOnly")
        observe = ["TKClaimWhite", "TKNoWhite", "TKTabReceipt", "JukeboxExitPurchase",
                   "TKJukeboxNoClaimSlot" if phase == "jukebox" else "TKFreeTrackOnly"]
        ok, hits = self.task("TKVisitTab", overrides, observe)
        if "JukeboxExitPurchase" in hits and "TKTabReceipt" not in hits:
            if phase == "focus" and (span := self.focus_collected()):
                self.phase(phase, "done" if "TKClaimWhite" in hits else "skipped",
                           f"已关闭典藏推荐，普通光碟第 {span[0]}–{span[1]} 级已核对领取勾。")
            else:
                self.phase(phase, "unverified", f"{title}遇到购买提示，已关闭，发奖未核实。")
        elif "TKTabReceipt" in hits:
            self.phase(phase, "done", f"{title}已识别到发奖弹窗。")
        elif ok and {"TKNoWhite", "TKClaimWhite"} <= hits:
            self.phase(phase, "done", f"{title}的一键领取已由可用变为灰色。")
        elif ok and "TKNoWhite" in hits:
            self.phase(phase, "skipped", f"{title}已打开，一键领取呈灰色。")
        elif "TKJukeboxNoClaimSlot" in hits:
            if "TKClaimWhite" in hits:
                self.phase(phase, "done", f"{title}已执行一键领取，已核对领取按钮消失。")
            else:
                self.phase(phase, "skipped", f"{title}当前无一键领取，已核对右下角仅有典藏光碟入口。")
        elif "TKFreeTrackOnly" in hits and (span := self.focus_collected()):
            self.phase(phase, "skipped", f"等级 {span[1]}，普通光碟第 {span[0]}–{span[1]} 级均有领取勾，页内无一键领取。")
        else:
            self.phase(phase, "unverified", f"未能核实{title}的领取结果。")

    def jukebox(self, needed=None):
        tabs = {"jukebox", "focus"} if needed is None else needed
        entry_phase = "jukebox" if "jukebox" in tabs else "focus"
        self.phase(entry_phase, "running", "正在进入吼吼点唱机核对奖励。")
        # p_bpview_reward / p_bpview_task are the CN client's names for the two tabs.
        icon = picture("jukebox-home", [150, 25, 385, 88])
        icon["recognition"]["param"]["threshold"] = 0.67  # animated record face
        overrides = {
            "TKVisitJukebox": {"next": ["TKInsideJukebox", "TKJukeboxHomeIcon", "Sub_JukeboxBadge",
                                        "Sub_JukeboxBadge_CarnivalAlbum"], "timeout": 4500},
            # The lower part of the record icon is visible with or without a badge.
            "TKJukeboxHomeIcon": {**together(icon, "HomeFlag"),
                                  "action": "Click", "max_hit": 1, "post_delay": 1200,
                                  "next": ["TKInsideJukebox"], "timeout": 7500},
            "Sub_JukeboxBadge": {"next": ["TKInsideJukebox"], "max_hit": 1, "timeout": 5500},
            "Sub_JukeboxBadge_CarnivalAlbum_FlagInActivityMain": {"next": ["TKInsideJukebox"]},
            "TKInsideJukebox": together(ocr("读碟时间", [1030, 42, 214, 80]),
                                        ocr("专注嘉奖", [818, 42, 212, 80])),
        }
        _, hits = self.task("TKVisitJukebox", overrides, ["TKInsideJukebox"])
        if "TKInsideJukebox" in hits:
            if "jukebox" in tabs:
                self.collect_tab("jukebox", "读碟时间", [1030, 42, 214, 80], [1036, 63, 10, 10])
            if "focus" in tabs:
                self.phase("focus", "running", "检查专注嘉奖免费奖励。")
                self.collect_tab("focus", "专注嘉奖", [818, 42, 212, 80], [838, 63, 10, 10])
        else:
            for key in ("jukebox", "focus"):
                if key in tabs:
                    self.phase(key, "unverified", "未识别到点唱机页签。")

    def exit_game(self, keep_session):
        self.phase("logout", "running", "正在退出游戏客户端。" if keep_session else "正在退出官服账号。")
        if keep_session:
            result = self.adb(self.args, "-s", self.args.address, "shell", "am", "force-stop", self.package)
            if result.returncode != 0:
                raise RuntimeError("退出游戏客户端失败。")
            for _ in range(6):
                pid = self.adb(self.args, "-s", self.args.address, "shell", "pidof", self.package)
                if pid.returncode == 1 and not pid.stdout.strip() and not pid.stderr.strip():
                    self.phase("logout", "done", "游戏进程已退出，已为下次日程保留登录会话。")
                    return
                if self.stop.wait(0.5):
                    raise InterruptedError
            raise RuntimeError("未核实游戏进程已退出。")
        if not self.home()[0]:
            raise RuntimeError("未识别可安全退出的主界面。")
        self.open_panel()
        self.phase("logout", "done", "已核对返回官服登录页。")

    def restore_daily(self, preset):
        resume = preset["resume"]
        prior = resume["previous"]
        phases = prior["phases"]
        steps = set(resume["steps"])
        awards = {"wilderness", "dailyTasks", "weeklyTasks", "jukebox", "focus"}
        awards.update(key for key in ("dreamWeekly","revelry") if key in phases)
        if "mailbox" in phases:
            awards.add("mailbox")
        def settled(key):
            if key == "limbo" and phases.get(key, {}).get("state") == "manual":
                handoff = prior.get("limboProgress") or {}
                floor = handoff.get("floor")
                return (handoff.get("reason") == "manual" and type(floor) is int
                        and (preset.get("limbo") or {}).get("manualFrom", 8) <= floor <= 7)
            return phases.get(key, {}).get("state") in ("done", "skipped")
        earlier_login = (prior.get("priorLoginVerified") is True and prior.get("freeBefore") == 2
                         and prior.get("freeCompleted") == 2 and prior.get("freeUncertainEntry") is False)
        if (preset["mode"] != "daily" or resume["day"] != self.day or prior["analysisDay"] != self.day
                or (phases.get("login", {}).get("state") != "done" and not earlier_login)
                or phases.get("material", {}).get("state") not in ("done", "skipped", "unverified")
                or steps - (awards | {"freeAnalysis", "logout", "closeEmulator"})
                or "logout" not in steps
                or (("closeEmulator" in steps) != bool(preset.get("closeEmulator")))
                or (preset.get("extra") and not settled("extra"))
                or ((preset.get("limbo") or {}).get("enabled") and not settled("limbo"))
                or (preset.get("silence") and not all(phases.get(k, {}).get("state") == "done" for k in ("silence", "silenceReturn")))
                or (preset.get("storyProgress") and phases.get("storyProgress", {}).get("state") != "done")
                or any((key in steps) == settled(key) for key in awards | {"freeAnalysis"})):
            raise ValueError
        results, total = prior["materialResults"], prior["completed"]
        if (type(total) is not int or total < 0 or not isinstance(results, list)
                or any(type(item.get("completed")) is not int or item["completed"] < 0
                       or item.get("state") not in ("done", "insufficient", "locked", "unverified", "ready") for item in results)
                or sum(item["completed"] for item in results) != total):
            raise ValueError
        unknown_material = not settled("material")
        if unknown_material != any(item["state"] == "unverified" for item in results):
            raise ValueError
        if not unknown_material and any(item["state"] == "ready" for item in results):
            raise ValueError
        before, completed = prior.get("freeBefore"), prior["freeCompleted"]
        if (type(before) is not int or not 0 <= before <= 2 or type(completed) is not int or not 0 <= completed <= before
                or prior.get("freeUncertainEntry") is True):
            raise ValueError
        if "freeAnalysis" in steps:
            read_failed = phases.get("freeAnalysis", {}).get("message") == "未确认本游戏日意志解析 07 剩余免费次数。"
            if before == 0 or (prior.get("freeUncertainEntry") is not False and not (completed > 0 and read_failed)):
                raise ValueError
        self.material, self.material_results = total, results
        if unknown_material and getattr(self.args, "root", None):
            from mumu_material_review import review_no_entry
            self.material_review = review_no_entry(Path(self.args.root) / "debug" / "timekeeper" / "maafw.log", prior)
        self.extra = prior.get("extraCompleted", 0)
        self.limbo_receipts = prior.get("limboReceipts")
        self.limbo_progress = prior.get("limboProgress")
        self.story_progress = prior.get("storyProgress")
        self.free_before, self.free, self.free_remaining = before, completed, prior.get("freeRemaining")
        self.can_recover_analysis_result = ("freeAnalysis" in steps and before == completed == 2
                                            and prior.get("freeUncertainEntry") is False)
        for key, data in phases.items():
            if key in ("login", "logout", "closeEmulator", "startEmulator") or key in steps:
                continue
            if settled(key):
                self.phase(key, data["state"], data.get("message", ""))
        return steps

    def run(self, preset, credentials, free_task, run_one, run_batch):
        daily = preset["mode"] == "daily"
        chapter = preset["mode"] == "chapterOne"
        sign_in = daily or chapter or preset["mode"] in ("limbo", "silence")
        target = preset.get("target", {})
        only_analysis = target.get("kind") == "analysis"
        self.emit(state="running", message="已启动本机委托。")
        signed_in = False
        try:
            if preset["mode"] == "exploration":
                from mumu_story import BATTLES, run_exploration
                current = foreground(self.args)
                review = preset.get("reviewStage")
                context = preset.get("resultContext", {})
                if (set(preset) - {"mode","candy","reviewStage","resultContext"} or preset.get("candy") is not False or any(credentials.values())
                        or (review is not None and (type(review) is not int or review not in BATTLES))
                        or (context and (not review or context.get("session") != self.limbo_process()))
                        or official_sdk(current) or not game_foreground(current)):
                    self.emit(state="blocked", message="请使用已登录的官服游戏会话提交单次活动探索。")
                    return
                if self.playback:
                    self.playback.watch_login = True
                self.current_phase = "exploration"
                complete = run_exploration(self, review, context.get("victory") is True, context.get("rewards")) if review else run_exploration(self)
                self.emit(state="done" if complete and not self.issues else "incomplete", **self.receipt(),
                          message=self.issues[-1] if self.issues else ("当期十个探索关卡与奖励已核对。" if complete else "活动探索待核实。"))
                return
            steps = None
            local_resume = preset.get("limboResume")
            if local_resume:
                self.limbo_receipts = local_resume["receipts"]
                self.limbo_progress = local_resume["progress"]
                self.limbo_session = local_resume.get("session")
                current = foreground(self.args)
                if (preset["mode"] != "limbo" or preset.get("scheduled") or self.day != local_resume["day"]
                        or not game_foreground(current) or official_sdk(current)
                        or (self.limbo_session and self.limbo_process() != self.limbo_session)):
                    self.emit(state="blocked", **self.receipt(), message="未核实原委托的游戏进程和游戏日，已保留现场。")
                    return
            if "resume" in preset:
                try:
                    steps = self.restore_daily(preset)
                except (AttributeError, KeyError, TypeError, ValueError):
                    self.emit(state="blocked", message="原单游戏日、已结算记录或委托范围无法核对，已停止续办。")
                    return
            if preset.get("scheduled") or steps is not None:
                try:
                    reason = self.scheduled_start_block()
                except RuntimeError:
                    reason = "无法读取 MuMu 前台状态，尚未开始本单。"
                if reason:
                    self.emit(state="blocked", retryBeforeStart=True, message=reason)
                    return
                if self.recover_analysis_result:
                    self.emit(message="原单两次意志解析已胜利，正在退出对应的结算页。", **self.receipt())
                    if not self.leave_analysis_result() or not self.home()[0]:
                        self.emit(state="blocked", message="原单已确认两胜，尚未安全退出意志解析结算页。", **self.receipt())
                        return
            if sign_in and not local_resume:
                self.phase("login", "running", "正在核对官服登录状态。")
                account = credentials.pop("account", "")
                has_account = bool(account)
                if chapter and has_account and game_foreground(foreground(self.args)) and not official_sdk(foreground(self.args)):
                    # Only dismiss the previous session's signed-out notice before an explicit account switch.
                    expired = together(ocr("^确[认定]$", [451,371,383,121]),
                                       ocr("在其他地方登录.{0,4}请返回登录界面", [180,242,925,137]))
                    self.task("TKExpiredBeforeSwitch", {"TKExpiredBeforeSwitch":{"next":["TKReturnToLogin"],"timeout":500},
                              "TKReturnToLogin":{**expired,"action":"Click","next":[],"post_delay":1800}})
                def enter_account_panel():
                    return self.cold_login_panel(account)
                login_result = authenticate(self.args, account, credentials.pop("password", ""),
                             enter_account_panel, self.stop, self.emit, sdk_consent=credentials.pop("sdkConsent", False),
                             cold_panel=enter_account_panel, preflight_sdk=self.preflight_sdk_idle)
                if (has_account or chapter) and self.playback:
                    self.playback.watch_login = True
            if chapter:
                from mumu_chapter import run_chapter
                if official_sdk(foreground(self.args)) or not game_foreground(foreground(self.args)):
                    self.emit(state="blocked",message="登录后尚未进入国服游戏画面。")
                    return
                if login_result == "password" and account_role(account, self.home_uid(), remember=True) == "other":
                    raise RuntimeError("登录后角色与本单账号的已知 UID 不符，已保留现场。")
                self.phase("login","done","官服密码已提交并返回游戏。" if login_result == "password" else "沿用本机国服游戏会话。")
                complete=run_chapter(self)
                if complete and preset.get("closeEmulator"):
                    self.exit_game(False)
                self.emit(state="done" if complete and not self.issues else "incomplete", **self.receipt(),
                          message=(self.issues[-1] if self.issues else "已核实第一章《在我们的时代里》通关。" if complete else "第一章进度待核实。"))
                return
            if sign_in and not local_resume:
                self.phase("login", "running", "正在核对签到月历、登录奖励和游戏首页。")
            home, claimed = (True, False) if local_resume else self.home(
                allow_title=sign_in, scheduled_entry=bool(preset.get("scheduled")))
            login_rewards = ("已处理登录奖励弹窗。" if claimed or self.entry_reward_seen else "")
            if self.calendar_dismissed:
                login_rewards += "签到月历已关闭。" if home else "已尝试关闭签到月历。"
            if not home:
                if sign_in:
                    self.phase("login", "unverified", login_rewards + "登录后的主界面尚未识别，未开启任何挑战。")
                self.emit(state="blocked", message=login_rewards + "未识别到登录后的游戏主界面。")
                return
            if sign_in and not local_resume and login_result == "password":
                if account_role(account, self.home_uid(), remember=True) == "other":
                    raise RuntimeError("登录后角色与本单账号的已知 UID 不符，已保留现场。")
            signed_in = True
            if sign_in:
                self.phase("login", "done", "沿用原单已登录会话，游戏位于前台。" if local_resume else
                           ("已核对角色 UID，沿用当前账号。" if login_result == "verified-session" else "游戏主界面已确认。") + login_rewards)
            if daily and steps is None and preset.get("storyProgress") is True:
                from mumu_story import run_story
                signed_in = False
                if not run_story(self):
                    self.emit(state="incomplete", **self.receipt(), message=self.issues[-1])
                    return
                signed_in = True
            if (daily or only_analysis) and (steps is None or "freeAnalysis" in steps):
                limit = 2 if daily else min(2, preset["count"])
                outcome = (self.free_analysis(free_task, limit) if steps is None else
                           self.free_analysis(free_task, limit, expected=self.free_before - self.free))
                if outcome is False:
                    signed_in = False
                    self.emit(state="incomplete", **self.receipt(), message=self.issues[-1])
                    return
            if daily and steps is None:
                targets = [t for t in preset.get("targets", [target]) if t.get("kind") != "analysis"]
                if targets:
                    self.rotate_materials(targets, preset, run_one)
                else:
                    self.phase("material", "skipped", "旧委托的意志解析目标已合并到本日免费额度。")
            elif not only_analysis and not sign_in:
                self.phase("material", "running", "根据关卡消耗和当前活性计算复现次数。")
                ok, self.material, exhausted = run_batch(preset)
                state = "done" if ok and self.material == preset["count"] else "unverified"
                why = "活性不足。" if exhausted else ""
                self.phase("material", state, f"{why}已核对目标关卡结算 {self.material}/{preset['count']} 次。")
            extra = preset.get("extra")
            if daily and steps is None and extra:
                if extra.get("target", {}).get("kind") == "analysis":
                    self.phase("extra", "skipped", "意志解析已使用本日独立免费额度。")
                elif self.home()[0]:
                    self.phase("extra", "running", "执行额外关卡委托。")
                    ok, self.extra, exhausted = run_batch(extra)
                    state = "done" if ok and self.extra == extra["count"] else "unverified"
                    why = "活性不足。" if exhausted else ""
                    self.phase("extra", state, f"{why}额外关卡结算 {self.extra}/{extra['count']} 次。")
                else:
                    self.phase("extra", "unverified", "额外关卡未识别到主界面。")
            if daily and (steps is None or "wilderness" in steps):
                if self.home()[0]:
                    self.wilderness()
                else:
                    self.phase("wilderness", "unverified", "未能返回主界面检查荒原。")
            limbo = preset.get("limbo") or {}
            if sign_in and steps is None and limbo.get("enabled"):
                # A reset dialog or a battle can be on screen even when the
                # detector raises. Only its explicit safe return permits logout.
                signed_in = False
                self.current_phase = "limbo"
                if not local_resume and not self.home()[0]:
                    self.phase("limbo", "unverified", "未能返回主界面进行深眠挑战。")
                    self.emit(state="incomplete", **self.receipt(), message=self.limbo_message + "已保留现场。")
                    return
                from mumu_limbo import run_limbo
                if not self.limbo_session:
                    self.limbo_session = self.limbo_process()
                safe = run_limbo(self, limbo, resume=local_resume) if local_resume else run_limbo(self, limbo)
                if safe is not True:
                    self.emit(state="stopped" if self.stop.is_set() else "incomplete", **self.receipt(),
                              message=(self.limbo_message or "深眠状态尚未核实。") + "当前游戏画面已保留。")
                    return
                signed_in = True
            if daily:
                for group, action in [(("dailyTasks","weeklyTasks"), self.task_awards),
                                      (("dreamWeekly",), self.dream_weekly), (("revelry",), self.revelry),
                                      (("jukebox","focus"), self.jukebox)]:
                    if steps is not None and not steps.intersection(group):
                        continue
                    if self.home()[0]:
                        if steps is None or len(group) == 1:
                            action()
                        else:
                            action(steps.intersection(group))
                    else:
                        for key in group:
                            if steps is None or key in steps:
                                self.phase(key, "unverified", "未返回主界面，奖励未核对。")
                if steps is None or "mailbox" in steps:
                    if self.home()[0]:
                        self.mailbox()
                    else:
                        self.phase("mailbox", "unverified", "未能返回主界面检查邮箱。")
            if steps is None and (preset["mode"] == "silence" or preset.get("silence")):
                from mumu_silence import run_silence
                signed_in = False
                self.current_phase = "silence"
                if not self.home()[0]:
                    self.phase("silence", "unverified", "未能返回游戏首页开始演绎。")
                elif run_silence(self):
                    signed_in = True
                if not signed_in:
                    self.emit(state="incomplete", **self.receipt(), message=self.issues[-1])
                    return
        except InterruptedError:
            pass
        except OtherDeviceLogin as error:
            self.session_conflict = {"kind": "other-device", "beforeGameplay": not signed_in and self.current_phase == "login",
                                     "occurredAt": datetime.now(BEIJING).isoformat()}
            signed_in = False
            self.phase(self.current_phase, "unverified", str(error))
        except RuntimeError as error:
            self.phase(self.current_phase, "failed", str(error))
        finally:
            credentials.clear()
            if sign_in and signed_in and not self.stop.is_set():
                try:
                    self.exit_game(preset.get("keepSession", False))
                except InterruptedError:
                    pass
                except OtherDeviceLogin as error:
                    self.session_conflict = {"kind": "other-device", "beforeGameplay": False,
                                             "occurredAt": datetime.now(BEIJING).isoformat()}
                    self.phase("logout", "unverified", str(error))
                except RuntimeError as error:
                    self.phase("logout", "unverified", str(error))
        state = "stopped" if self.stop.is_set() else "incomplete" if self.issues else "done"
        receipt = self.receipt()
        if only_analysis and not sign_in:
            receipt["completed"] = self.free
        summary = "" if chapter or preset["mode"] in ("limbo", "exploration", "silence") else f"免费意志解析结算 {self.free} 次，材料关卡结算 {self.material} 次。"
        if (preset["mode"] == "silence" or preset.get("silence")) and signed_in and not self.stop.is_set() and steps is None:
            summary += "无声综合征已结算 1 局。"
        if self.limbo_receipts is not None:
            summary += f"深眠本单确认胜利 {len(self.limbo_receipts)} 场。"
        if preset["mode"] == "limbo":
            summary += self.limbo_message or "深眠挑战尚未核对。"
        if self.issues and self.issues[-1] not in summary:
            summary = " ".join(filter(None, (summary, self.issues[-1])))
        self.emit(state=state, **receipt, message=summary)
