import argparse
from contextlib import contextmanager
import errno
import hashlib
import json
import os
import re
import subprocess
import sys
import threading
from time import monotonic
from pathlib import Path

# M9A ships Python in isolated ._pth mode; sibling companion modules are
# otherwise absent even when this script is invoked by absolute path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.dont_write_bytecode = True
from mumu_daily import Commission, ocr, together
from mumu_login import OtherDeviceLogin, OTHER_DEVICE_TEXT, OTHER_DEVICE_BUTTON, foreground, game_foreground

GAME = "com.shenlan.m.reverse1999"
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
COUNT = re.compile(r"(?:累计已刷|任务结束，总共刷了)\s*(\d+)\s*次")


class DeviceBusy(Exception):
    pass


def conflict_probe(controller, resource, args):
    from maa.pipeline import JOCR
    from maa.tasker import Tasker
    # Recognition is submitted to a separate read-only tasker. The game tasker
    # may be busy waiting for a result; enqueueing a probe on it could deadlock.
    reader = Tasker()
    if not reader.bind(resource, controller):
        raise RuntimeError("无法绑定官服登录冲突识别组件。")

    def probe():
        cap = controller.post_screencap().wait()
        frame = cap.get() if cap.succeeded else None
        if frame is None:
            return False
        h, w = frame.shape[:2]
        def match(pattern, top, bottom):
            roi = (int(w * .12), int(h * top), int(w * .76), int(h * (bottom-top)))
            job = reader.post_recognition("OCR", JOCR(expected=[pattern], roi=roi, threshold=.80), frame).wait()
            detail = job.get() if job.succeeded else None
            return any(n.recognition and n.recognition.hit and
                       re.search(pattern, getattr(n.recognition.best_result, "text", ""))
                       for n in detail.nodes) if detail else False
        return (match(OTHER_DEVICE_TEXT, .22, .73) and match(OTHER_DEVICE_BUTTON, .42, .89)
                and game_foreground(foreground(args)))
    return probe


class BattlePlayback:
    """Watch the speed control during a challenge without starting another Maa task."""

    def __init__(self, controller, stop, report, make_guard):
        self.controller, self.stop, self.report = controller, stop, report
        self.make_guard = make_guard
        self.guard = None
        self.next_check = 0
        self.state = None
        self.watch_login = False
        self.probe_conflict = None
        self.stop_job = None
        self.next_conflict_check = 0

    @contextmanager
    def challenge(self):
        self.guard = self.make_guard()
        self.next_check = 0
        self.state = None
        self.publish('pending')
        try:
            yield
        finally:
            self.guard = None

    def publish(self, state):
        if self.state != state:
            self.state = state
            self.report(battleSpeed={'state': state})

    def wait(self, job):
        watching = self.watch_login and self.probe_conflict is not None
        if self.guard is None and not watching:
            return job.wait()
        while not job.done and not self.stop.is_set():
            if watching and monotonic() >= self.next_conflict_check:
                self.next_conflict_check = monotonic() + 3
                if self.probe_conflict():
                    self.stop_job()
                    job.wait()
                    raise OtherDeviceLogin()
            if self.guard is not None and monotonic() >= self.next_check:
                try:
                    observed = self.guard.poll(self.controller)
                except (OSError, RuntimeError, ValueError):
                    # A missing frame must not abandon a challenge before its
                    # result has been recorded, or count a speed change twice.
                    observed = 'unknown'
                if observed == 'double':
                    self.publish('verified')
                elif observed == 'direct':
                    self.publish('direct')
                elif observed in ('single', 'switched', 'pending'):
                    self.publish('pending')
                self.next_check = monotonic() + 1.1
            if not job.done:
                self.stop.wait(.18)
        return job.wait()


@contextmanager
def device_lock(address, directory=None):
    directory = directory or (Path(os.environ["LOCALAPPDATA"]) / "TimekeeperOffice")
    directory.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(address.encode("ascii")).hexdigest()[:24]
    # Keep the inode permanently. The open file handle, not a stale PID or the
    # existence of a file, owns the lock across independent runner instances.
    with (directory / f"mumu-{key}.lock").open("a+b") as handle:
        handle.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            raise DeviceBusy from None
        yield


def emit(**data):
    print("TIMEKEEPER " + json.dumps(data, ensure_ascii=False), flush=True)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def case(option, name):
    return next(item.get("pipeline_override", {}) for item in option["cases"] if item["name"] == name)


def material_stage_guard(target):
    stage = target["stage"]
    chapter, episode = stage[:-1].split("-")
    title = target.get("title", "").removeprefix(stage[:-1] + " ").strip()
    # The same episode number occurs in every chapter. Match both labels and
    # read the price on the stage detail before entering the team screen.
    return together(
        ocr("^开始行动$", [1060, 578, 191, 66]),
        ocr(rf"^0?{int(chapter)}\s*(?:ST|ND|RD|TH)$", [950, 82, 228, 54]),
        ocr(rf"^0?{int(episode)}$", [988, 65, 225, 64]),
        ocr(re.escape(title) if title else r"\S+", [850, 115, 407, 87]),
        ocr("厄险" if stage.endswith("E") else "故事|普通", [880, 239, 340, 49]),
        ocr(r"^[ 　]*[0-9０-９]{1,4}[ 　]*$", [1134, 18, 65, 31], single=True),
        ocr(r"^[-−－]\s*[1-9１-９][0-9０-９]?$", [914, 595, 60, 39], single=True),
    )


def register_material_budget(resource, record):
    from maa.custom_action import CustomAction

    @resource.custom_action("TimekeeperReadMaterialBudget")
    class ReadMaterialBudget(CustomAction):
        def run(self, context, argv):
            results = getattr(argv.reco_detail.best_result, "sub_results", ())
            if len(results) != 7 or not all(result.hit for result in results):
                return False
            _, chapter, episode, title, difficulty, balance, cost = [r.best_result.text for r in results]
            available = int(balance)
            price = int(cost.strip()[1:].strip())
            record({"chapter": chapter, "episode": episode, "title": title, "difficulty": difficulty,
                    "availableAP": available, "costAP": price})
            after = "TKMaterialInsufficient" if available < price else "TKEnterMaterial"
            return context.override_next(argv.node_name, [after])


def pipeline(root, preset):
    combat_task = read_json(root / "tasks/Combat.json")
    combat = combat_task["option"]
    candy = read_json(root / "tasks/Psychube.json")["option"]["吃糖"]
    custom_count = combat["作战次数(自定义)"]["pipeline_override"]
    substitutions = {"{作战次数}": preset["count"]}
    target = preset.get("target", {})
    kind = target.get("kind") if preset["mode"] in ("target", "daily") else preset["mode"]
    stage = target.get("stage", preset.get("stage", ""))
    if kind == "mainline":
        index = read_json(root / "data/combat/drop_index.json")
        if not re.fullmatch(r"\d{1,2}-\d{1,2}[EG]", stage) or stage not in index:
            raise ValueError("M9A 目录中没有该主线关卡。")
        difficulty = "厄险" if stage.endswith("E") else "故事"
        chapter, number = stage[:-1].split("-")
        substitutions["{章节号}-{关卡号}"] = f"{chapter}-{number}"
        task = next(item for item in combat_task["task"] if item["name"] == "常规作战")
    elif kind in ("resource", "insight", "analysis"):
        if not re.fullmatch({"resource": r"(MA|LP)-0[1-6]", "insight": r"(ME|SL|BW|SS)-0[1-6]",
                             "analysis": r"Psychube-07"}[kind], stage):
            raise ValueError("不支持此资源关卡。")
        task = next(item for item in combat_task["task"] if item["name"] == "常规作战")
    elif kind in ("current", "rerun"):
        activity = read_json(root / "tasks/CombatActivity.json")
        task = next(item for item in activity["task"] if item["name"] == "活动代币刷取")
    else:
        raise ValueError("无法识别委托的关卡类型。")

    def expand(value):
        if isinstance(value, dict):
            return {key: expand(item) for key, item in value.items()}
        if isinstance(value, list):
            return [expand(item) for item in value]
        return substitutions.get(value, value)

    override = {
        **expand(custom_count),
        **case(combat["掉落统计上报"], "No"),
        "EquipmentOverflowDissociate": {"enabled": False},
    }
    if kind == "mainline":
        selection = expand(combat["作战关卡(自定义)"]["pipeline_override"])["SelectCombatStage"]
        selection.update(case(combat["主线关卡难度"], difficulty)["SelectCombatStage"])
        override["SelectCombatStage"] = selection
    elif kind in ("resource", "insight", "analysis"):
        # SelectCombatStage resolves ResourceChapter_<prefix> and zero-pads the
        # requested episode before searching its OCR label, including odd stages.
        override["SelectCombatStage"] = {"action": {"param": {"custom_action_param": {"stage": stage}}},
                                         "attach": {"level": None}}
    else:
        options = activity["option"]
        override.update(case(options["复刻模式"], "Yes" if preset["mode"] == "rerun" else "No"))
        override.update(case(options["活动难度"], preset["difficulty"]))
    if not preset["candy"]:
        override.update(case(candy, "No"))
    # Refuse to execute with an unbounded default if the resource format changes.
    if override["AllIn"]["action"]["param"]["custom_action_param"]["target_count"] != preset["count"]:
        raise ValueError("M9A 作战次数配置格式已变更。")
    return task["entry"], override


def adb_call(args, *command):
    return subprocess.run(
        [args.adb, *command], capture_output=True, text=True, encoding="utf-8",
        errors="replace", timeout=12, check=False, creationflags=CREATE_NO_WINDOW,
    )


def device_state(args):
    if adb_call(args, "-s", args.address, "get-state").stdout.strip() != "device":
        adb_call(args, "connect", args.address)
    state = adb_call(args, "-s", args.address, "get-state")
    if state.stdout.strip() != "device":
        return "blocked", "未能连接 MuMu ADB。请检查实例是否已启动及端口是否匹配。"
    activity = adb_call(args, "-s", args.address, "shell", "dumpsys", "activity", "activities")
    resumed = [line for line in activity.stdout.splitlines() if "topResumedActivity" in line or "mResumedActivity" in line]
    if not any(GAME + "/" in line for line in resumed):
        return "blocked", "ADB 已连接。请把《重返未来：1999》官服切到模拟器前台。"
    if any("AccountControllerActivity" in line for line in resumed):
        return "blocked", "ADB 已连接，游戏停在官方登录页。请在游戏内登录后进入主界面。"
    return "ready", "ADB 已连接，官服游戏位于前台。"


def execute(args, root, preset, entry, override, credentials=None, report=emit):
    os.environ["MAAFW_BINARY_PATH"] = str(root)
    from maa.agent_client import AgentClient
    from maa.controller import AdbController
    from maa.define import MaaAdbInputMethodEnum, MaaAdbScreencapMethodEnum
    from maa.resource import Resource
    from maa.tasker import Tasker
    from mumu_battle_speed import BattleSpeedGuard

    Tasker.set_log_dir(str(root / "debug" / "timekeeper"))
    controller = AdbController(
        args.adb, args.address, MaaAdbScreencapMethodEnum.Encode, MaaAdbInputMethodEnum.AdbShell,
        agent_path=root / "MaaAgentBinary",
    )
    if not controller.post_connection().wait().succeeded:
        if preset.get("scheduled"):
            emit(state="blocked", retryBeforeStart=True, message="MuMu 连接尚未就绪，请保持模拟器运行。")
            return
        raise RuntimeError("MaaFramework 无法连接 MuMu。")
    resource = Resource()
    if not resource.post_bundle(root / "resource/base").wait().succeeded:
        raise RuntimeError("M9A 官服资源加载失败。")
    managed = preset["mode"] in ("daily", "target", "limbo", "chapterOne", "exploration", "lucidscape", "silence")
    if managed:
        if not resource.post_bundle(Path(__file__).resolve().parent / "mumu-resources").wait().succeeded:
            raise RuntimeError("无法加载司辰事务所的意志解析识别素材。")
    tasker = Tasker()
    if not tasker.bind(resource, controller):
        raise RuntimeError("MaaFramework 任务绑定失败。")

    # Only travel via recognized navigation buttons. Confirm the signed-in home
    # screen before starting a combat task.
    home = resource.get_node_data("HomeFlag")["recognition"]
    check_pipeline = {
        "TimekeeperCheckHome": {
            "next": ["TimekeeperHomeFlag", "[JumpBack]HomeButton", "[JumpBack]BackButton"],
            "timeout": 6500, "on_error": [],
        },
        "TimekeeperHomeFlag": {"recognition": home, "action": "DoNothing", "next": []},
        "HomeButton": {"max_hit": 2, "next": [], "post_delay": 900},
        "BackButton": {"max_hit": 3, "next": [], "post_delay": 600},
    }
    if not managed and not tasker.post_task("TimekeeperCheckHome", check_pipeline).wait().succeeded:
        emit(state="blocked", message="已连接游戏，但未识别到登录后的主界面。请返回游戏主界面。")
        return

    client = AgentClient.create_tcp()
    client.set_timeout(35000)
    agent_env = {**os.environ, "PI_RESOURCE": "官服", "PI_CONTROLLER": "ADB", "PI_CLIENT_NAME": "Timekeeper",
                 "PI_LANGUAGE": "zh_cn"}
    agent_env.pop("PI_USER_DATA_DIR", None)
    agent = subprocess.Popen(
        [sys.executable, "-u", str(root / "agent/main.py"), client.identifier],
        cwd=root, env=agent_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace", creationflags=CREATE_NO_WINDOW,
    )
    completed = 0
    stop = threading.Event()
    playback = BattlePlayback(controller, stop, report, BattleSpeedGuard)
    settled = threading.Event()
    exhausted = threading.Event()
    aborted = threading.Event()

    def read_lines():
        nonlocal completed
        for line in agent.stdout:
            if "未启用吃糖，直接结束刷图任务" in line or "体力不足且无法通过吃糖继续" in line:
                exhausted.set()
            if "无法获取可复现次数，终止刷图任务" in line:
                aborted.set()
            # The upstream preparation message also contains the last total.
            # Only progress and finish messages follow a settled batch.
            match = COUNT.search(line) if "准备复现" not in line else None
            if match:
                completed = int(match[1])
                if not managed:
                    emit(completed=completed, message=f"游戏已结算 {completed} 次。")
                if "任务结束，总共刷了" in line:
                    settled.set()
            elif "体力不足" in line or "跳过" in line or "未找到" in line:
                message = re.sub(r"\x1b\[[0-9;]*m", "", line.strip().split(" - ")[-1])
                emit(message=message[:150])

    def watch_stop():
        for line in sys.stdin:
            if line.strip() == "stop":
                stop.set()
                tasker.post_stop()
                return

    reader = threading.Thread(target=read_lines, daemon=True)
    reader.start()
    try:
        if not client.bind(resource) or not client.connect():
            raise RuntimeError("无法启动 M9A 活动识别组件。")
        if not client.register_sink(resource, controller, tasker):
            raise RuntimeError("无法连接 M9A 任务状态监听。")
        threading.Thread(target=watch_stop, daemon=True).start()
        if managed:
            commission = Commission(tasker, resource, stop, report, args, adb_call, GAME)
            commission.playback = playback
            if (credentials or {}).get("account") or preset["mode"] in ("chapterOne", "exploration", "lucidscape", "silence"):
                playback.probe_conflict = conflict_probe(controller, resource, args)
                playback.stop_job = tasker.post_stop
            active_material = {}

            def record_material_budget(reading):
                active_material.setdefault("firstAvailableAP", reading["availableAP"])
                active_material["lastStageReading"] = reading
                commission.phase(commission.current_phase, "running",
                                 f"已核对 {reading['chapter']}-{reading['episode']} "
                                 f"{reading['title']} · {reading['difficulty']}，"
                                 f"活性 {reading['availableAP']}，单次消耗 {reading['costAP']}。")

            register_material_budget(resource, record_material_budget)

            def run_single(batch):
                nonlocal active_material
                single_entry, params = pipeline(root, {**batch, "count": 1, "candy": False})
                target = batch.get("target", {})
                active_material = target
                if target.get("kind") == "mainline":
                    ready = resource.get_node_data("ReadyForAction")
                    params.update({
                        "ReadyForAction": {"action": "DoNothing", "next": ["TKCheckMaterial"], "timeout": 7500},
                        "TKCheckMaterial": {
                            **material_stage_guard(target),
                            "action": {"type": "Custom", "param": {"custom_action": "TimekeeperReadMaterialBudget"}},
                        },
                        "TKMaterialInsufficient": {"action": "DoNothing", "next": []},
                        "TKEnterMaterial": {**material_stage_guard(target), "action": "Click",
                                            "post_wait_freezes": ready["post_wait_freezes"], "next": ready["next"]},
                    })
                # Validate the displayed multiplier as well as the upstream count.
                params["TargetCountStartReplay"] = {
                    **together("FlagInStartReplay", ocr("^[1１]$", [844, 646, 16, 22], single=True)),
                    "action": "Click", "max_hit": 1,
                }
                nodes = ["TargetCountProgress", "TargetCountDetermine", "TargetCountAbort", "TargetCountFinish",
                         "TKMaterialInsufficient"]
                with commission.battle_playback():
                    ok, hits = commission.task(single_entry, params, nodes)
                if ok and "TKMaterialInsufficient" in hits:
                    return "insufficient"
                # These nodes belong to this exact one-battle job. Other stages'
                # delayed log output cannot turn into a settlement here.
                if "TargetCountProgress" in hits:
                    return "won"
                if ok and {"TargetCountDetermine", "TargetCountFinish"} <= hits and "TargetCountAbort" not in hits:
                    return "insufficient"
                if not ok:
                    _, locked = commission.task("TKCheckLocked", {
                        "TKCheckLocked": {"next": ["TKStageLocked"], "timeout": 900},
                        "TKStageLocked": ocr("关卡尚未开启|关卡未解锁|该关卡尚未开放|该关卡未开放"),
                    }, ["TKStageLocked"])
                    if locked:
                        return "locked"
                return "unverified"

            def run_one(target):
                return run_single({"mode": "target", "target": target})

            def run_batch(batch):
                nonlocal completed
                if preset["mode"] == "daily":
                    # A daily order can run many earlier combat jobs in this
                    # worker. Attribute extra battles from their own job IDs.
                    total = 0
                    while total < batch["count"]:
                        if total and not commission.home()[0]:
                            return False, total, False
                        outcome = run_single(batch)
                        if outcome != "won":
                            return outcome == "insufficient", total, outcome == "insufficient"
                        total += 1
                        commission.extra = total
                        commission.phase("extra", "running", f"额外关卡已结算 {total}/{batch['count']} 次。")
                    return True, total, False
                batch_entry, params = pipeline(root, batch)
                settled.clear()
                exhausted.clear()
                aborted.clear()
                completed = 0
                with commission.battle_playback():
                    ok, hits = commission.task(batch_entry, params, ["TargetCountFinish", "TargetCountAbort"])
                if ok and "TargetCountFinish" in hits:
                    settled.wait(2)
                return ok and settled.is_set() and "TargetCountAbort" not in hits, completed, exhausted.is_set()

            if preset["mode"] == "lucidscape":
                from mumu_lucid import run_lucid
                run_lucid(commission, credentials or {})
                return
            commission.run(preset, credentials or {}, pipeline(root, {
                "mode": "target", "target": {"kind": "analysis", "stage": "Psychube-07"},
                "count": 1, "candy": False,
            }), run_one, run_batch)
            return
        label = preset["stage"][:-1] + " " + preset["difficulty"] if preset["mode"] == "mainline" else "活动代币"
        emit(state="running", message=f"已从游戏主界面启动 {label} 刷取。")
        with playback.challenge():
            job = playback.wait(tasker.post_task(entry, override))
    finally:
        if client.connected:
            client.disconnect()
        if agent.poll() is None:
            agent.terminate()
        agent.wait(timeout=8)
        reader.join(timeout=2)
    if stop.is_set():
        emit(state="stopped", completed=completed, message=f"已停止。已结算 {completed} 次。")
    elif job.succeeded and completed == preset["count"]:
        emit(state="done", completed=completed, message=f"已核对游戏结算，共完成 {completed} 次。")
    else:
        emit(state="incomplete", completed=completed, message=f"流程结束，确认结算 {completed}/{preset['count']} 次。")


def shutdown_instance(args):
    module = Path(__file__).with_name("mumu-emulator.cjs")
    result = subprocess.run([args.node, str(module), "--close-after-order", args.adb, args.address],
                            capture_output=True, encoding="utf-8", timeout=105,
                            creationflags=CREATE_NO_WINDOW, check=True)
    reply = json.loads(result.stdout)
    if reply.get("state") not in ("stopped", "manual") or not isinstance(reply.get("message"), str):
        raise ValueError("无法读取 MuMu 管理器关闭回执。")
    return reply


def run_order(args, root, preset, entry, override, credentials, *, run=execute, shutdown=shutdown_instance, report=emit):
    if not preset.get("closeEmulator"):
        return run(args, root, preset, entry, override, credentials)
    terminal = {}
    logged_out = False

    def collect(**data):
        nonlocal logged_out
        if data.get("phase") == "logout":
            logged_out = data.get("phaseState") == "done"
        if data.get("state") in ("done", "incomplete", "failed", "blocked", "stopped"):
            terminal.update(data)
        else:
            report(**data)

    # execute disconnects Maa before returning. The caller holds the device
    # lock across both game execution and the manager's shutdown confirmation.
    run(args, root, preset, entry, override, credentials, report=collect)
    if not terminal:
        return  # Connection preflight already reported the blocked state.
    conflict = (terminal.get("sessionConflict") or {}).get("kind") == "other-device"
    if not conflict and (terminal["state"] != "done" or not logged_out):
        if terminal["state"] == "done":
            terminal["state"] = "incomplete"
        report(phase="closeEmulator", phaseState="skipped", message="委托或登出未全部核实，已保留 MuMu 现场。")
    else:
        report(state="closing", phase="closeEmulator", phaseState="running", message="正在关闭本单使用的 MuMu 实例。")
        try:
            result = shutdown(args)
            stopped = result["state"] == "stopped"
            message = result["message"]
        except (OSError, subprocess.SubprocessError, ValueError, TypeError):
            stopped, message = False, "未收到可核对的 MuMu 关闭回执。"
        report(phase="closeEmulator", phaseState="done" if stopped else "unverified", message=message)
        if not stopped:
            terminal["state"] = "incomplete"
        terminal["message"] = (terminal.get("message", "") + " " + message).strip()
    report(**terminal)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True)
    parser.add_argument("--adb", required=True)
    parser.add_argument("--address", required=True)
    parser.add_argument("--preset")
    parser.add_argument("--credentials-stdin", action="store_true")
    parser.add_argument("--node")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    root = Path(args.root).resolve()
    preset = json.loads(args.preset) if args.preset else None
    try:
        credentials = json.loads(sys.stdin.readline()) if args.credentials_stdin else {}
        limbo = (preset or {}).get("limbo") or {}
        if "testFloor" in limbo:
            floor, manual = limbo["testFloor"], limbo.get("manualFrom")
            if (preset.get("mode") != "limbo" or limbo.get("enabled") is not True or preset.get("scheduled")
                    or "resume" in preset or type(floor) is not int or type(manual) is not int
                    or not 1 <= floor < manual <= 8):
                emit(state="blocked", message="重置复测仅可单次执行已确认的自动挑战星球。")
                return
        if not preset:
            state, message = device_state(args)
            emit(state=state, message=message)
            return
        with device_lock(args.address):
            state, message = device_state(args)
            if state == "blocked" and "未能连接" in message:
                emit(state=state, message=message, retryBeforeStart=True, emulatorOffline=True)
                return
            if state == "blocked" and preset["mode"] not in ("daily", "limbo", "chapterOne", "lucidscape", "silence"):
                emit(state=state, message=message)
                return
            entry, override = (None, {}) if preset["mode"] in ("daily", "target", "limbo", "chapterOne", "exploration", "lucidscape", "silence") else pipeline(root, preset)
            run_order(args, root, preset, entry, override, credentials)
    except DeviceBusy:
        emit(state="blocked", retryBeforeStart=True, message="已有执行器占用同一个 MuMu 实例，尚未开始本单。")
    except Exception as error:
        emit(state="failed", message=str(error)[:250])
        sys.exit(1)


if __name__ == "__main__":
    main()

