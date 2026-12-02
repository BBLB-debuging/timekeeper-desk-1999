"""Sign in through the official Android account form of the foreground game."""
import os
import re
import shlex
import sqlite3
import subprocess
import time
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from xml.etree import ElementTree as ET

GAME = "com.shenlan.m.reverse1999"
SDK = "AccountControllerActivity"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
SDK_FORM = GAME + "/com.ssgame.mobile.shenlan.ui.activity.AccountControllerActivity"
PROTOCOL_TEXT = "我已详细阅读并同意《许可及服务协议》、《隐私政策》和《儿童信息及隐私保护政策》"

# The official Chinese client names this message "repeat login".
OTHER_DEVICE_TEXT = (r"^(?:您的?|你的?|该)(?:帐|账)[号户](?:已|已经)?在(?:其他地方|其它地方|其他设备(?:上)?|其它设备(?:上)?|别处)"
                     r"(?:已|重新)?登[录陆][。！!，,]?(?:请(?:重新登录|返回登录界面)[。！!]?)?$")
OTHER_DEVICE_BUTTON = r"^(?:确定|确认|返回登录|重新登录|返回登录界面)[。！!]?$"


class OtherDeviceLogin(RuntimeError):
    def __init__(self):
        super().__init__("官服提示此账号已在其他设备登录，本机已停止操作。")


def sdk_other_device(nodes):
    labels = [re.sub(r"\s+", "", label) for node in nodes
              if not node.get("class", "").endswith("EditText") for label in node_name(node)]
    return any(re.fullmatch(OTHER_DEVICE_TEXT, s) for s in labels) and any(
        re.fullmatch(OTHER_DEVICE_BUTTON, s) for s in labels)


def adb(args, *command, stdin=None):
    try:
        call = subprocess.run(
            [args.adb, "-s", args.address, *command], input=stdin,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            creationflags=NO_WINDOW, timeout=14, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise RuntimeError("无法读取 MuMu 的游戏登录界面。") from None
    if call.returncode:
        raise RuntimeError("MuMu 官方登录界面操作未完成。")
    return call.stdout


def foreground(args):
    lines = adb(args, "shell", "dumpsys", "activity", "activities").splitlines()
    for marker in ("topResumedActivity", "mResumedActivity"):
        for line in lines:
            if marker in line:
                return line
    return ""


def game_foreground(current):
    return GAME + "/" in current


def official_sdk(current):
    return game_foreground(current) and SDK in current


def launch_game(args):
    output = adb(args, "shell", "cmd", "package", "resolve-activity", "--brief",
                 "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", GAME)
    names = [line.strip() for line in output.splitlines() if line.strip().startswith(GAME + "/")]
    if len(names) != 1 or not re.fullmatch(r"[A-Za-z0-9.$_/]+", names[0]):
        raise RuntimeError("未找到已安装的国服客户端。")
    adb(args, "shell", "am", "start", "-W", "-n", names[0])


def ui(args):
    # Some MuMu ADB transports return no hierarchy from exec-out. Give the
    # dumper a controlling tty before treating the SDK as unreadable.
    raw = adb(args, "exec-out", "uiautomator", "dump", "/dev/tty")
    if "<hierarchy" not in raw or "</hierarchy>" not in raw:
        if not official_sdk(foreground(args)):
            return []
        raw = adb(args, "shell", "-tt", "uiautomator", "dump", "/dev/tty")
    start = raw.find("<hierarchy")
    end = raw.find("</hierarchy>", start)
    if start < 0 or end < 0:
        return []
    try:
        root = ET.fromstring(raw[start:end + len("</hierarchy>")])
    except ET.ParseError:
        return []
    return [node.attrib for node in root.iter("node") if
            node.get("package") == GAME and node.get("enabled") == "true"
            and node.get("visible-to-user", "true") == "true"]


def node_name(node):
    return {str(node.get(key, "")).strip() for key in ("text", "content-desc", "hint")} - {""}


def named(nodes, *names):
    return next((n for n in nodes if node_name(n).intersection(names)), None)


def tap(args, node):
    if not official_sdk(foreground(args)):
        raise RuntimeError("登录页面已切换，已停止输入。")
    bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    if not bounds:
        raise RuntimeError("无法确定官方表单控件的位置。")
    x1, y1, x2, y2 = map(int, bounds.groups())
    if x2 <= x1 or y2 <= y1:
        raise RuntimeError("登录表单当前不可见。")
    adb(args, "shell", "input", "tap", str((x1+x2)//2), str((y1+y2)//2))


def input_field(args, field, value, secret):
    tap(args, field)
    def focused():
        current = next((n for n in ui(args) if n.get("focused") == "true"
                        and n.get("class", "").endswith("EditText")), None)
        if (not current or not official_sdk(foreground(args)) or
            (current.get("password") == "true") != secret or
            (field.get("resource-id") and field["resource-id"] != current.get("resource-id"))):
            raise RuntimeError("无法确认输入焦点位于正确的官方登录字段。")
        return current

    current = focused()
    if not secret and current.get("text") == value:
        return
    # Some MuMu SDK fields ignore Ctrl+A. Send plain Android navigation and
    # deletion keys. Secure fields can expose fewer mask characters than typed.
    delete_count = max(len(current.get("text", "")), 256 if secret else 128)
    adb(args, "shell", "input", "keyevent", "123", *(["67"] * delete_count))
    current = focused()
    remaining = current.get("text", "")
    # Some Android versions expose the field's placeholder as text when empty.
    hints = {"请输入密码", "请输入账号", "请输入手机号", "请输入手机号码", "请输入手机号或邮箱",
             "请输入手机号码/邮箱", "8–16位密码,包含大/小写字母+数字"}
    if remaining and remaining != current.get("hint") and remaining not in hints:
        raise RuntimeError("官方登录字段未成功清空，已停止重复输入。")
    script = []
    # Android's input text treats %s as a space; send '%' in a separate call.
    for piece in re.findall(r"%|[^%]+", value):
        script.append("input text " + shlex.quote(piece.replace(" ", "%s")))
    adb(args, "shell", "-T", "sh", stdin="set -e\n" + "\n".join(script) + "\n")


def auth_fields(nodes):
    edits = [n for n in nodes if n.get("class", "").endswith("EditText")]
    accounts = [n for n in edits if n.get("password") != "true"]
    secrets = [n for n in edits if n.get("password") == "true"]
    if len(accounts) == len(secrets) == 1:
        return accounts[0], secrets[0]
    return None


def dismiss_password_ime(args, nodes, account, stop):
    # Android may expose the underlying login button while the software keyboard
    # still covers the coordinates. BACK is permitted only within the same SDK form.
    prefix = GAME + ":id/"
    def same_form(snapshot, focused):
        fields = auth_fields(snapshot)
        button = named(snapshot, "登录", "登 录", "登　录", "登錄")
        return (fields and fields[0].get("text") == account and
                all(f.get("resource-id") == prefix+"shenlan_edittext_id" for f in fields) and
                (not focused or fields[1].get("focused") == "true") and
                button and button.get("resource-id") == prefix+"loginBtn")

    def exact_sdk():
        return re.search(re.escape(SDK_FORM) + r"(?=\s|\}|$)", foreground(args))

    def ime_state():
        raw = adb(args,"shell","dumpsys","input_method")
        shown = re.search(r"\bmInputShown=(true|false)\b",raw)
        return shown.group(1) if shown else None

    if not same_form(nodes, True):
        return nodes
    if not exact_sdk():
        raise RuntimeError("官服密码表单已离开前台，已停止提交。")
    if ime_state() != "true":
        return nodes
    if not same_form(ui(args), True) or not exact_sdk() or ime_state() != "true":
        raise RuntimeError("收起输入法前，官服表单或输入焦点发生变化。")
    adb(args,"shell","input","keyevent","4")
    for _ in range(8):
        if stop.wait(.25) is True or not exact_sdk():
            break
        if ime_state() == "false":
            updated = ui(args)
            if same_form(updated, False) and exact_sdk():
                return updated
            break
    raise RuntimeError("收起输入法后未核实原账号及登录按钮，已停止提交。")


def agreement_box(nodes):
    # The password-visibility switch is another unchecked box on the same form.
    box_id = GAME + ":id/shenlan_indexfragment_checkbox_id"
    boxes = [n for n in nodes if n.get("resource-id") == box_id]
    if boxes and (len(boxes) != 1 or boxes[0].get("checkable") != "true" or
                  boxes[0].get("checked") not in ("false", "true")):
        raise RuntimeError("无法确认官服登录协议选择框的状态，请在 MuMu 中查看。")
    return boxes[0] if boxes else None


def validate_consent_form(args, nodes, account=None):
    # UI snapshots contain only visible nodes of GAME. Require the SDK's exact
    # components and complete agreement text before using a local order grant.
    prefix = GAME + ":id/"
    terms = [n.get("text", "") for n in nodes if n.get("resource-id") == prefix + "shenlan_indexfragment_protocoltext_id"]
    fields = auth_fields(nodes)
    box = agreement_box(nodes)
    button = named(nodes, "登录", "登 录", "登　录")
    if (not re.search(re.escape(SDK_FORM) + r"(?=\s|\}|$)", foreground(args)) or
            terms != [PROTOCOL_TEXT] or not box or box.get("class") != "android.widget.CheckBox" or
            not button or button.get("resource-id") != prefix + "loginBtn" or not fields or
            any(field.get("resource-id") != prefix + "shenlan_edittext_id" for field in fields) or
            fields[0].get("password") != "false" or (account is not None and fields[0].get("text") != account)):
        raise RuntimeError("官服登录页的协议、账号或控件与本单授权不匹配，请在 MuMu 中查看。")
    if any(re.search("^验证码$|^短信验证码$|安全验证|滑动验证|人机验证|图形验证码|请输入验证码|获取验证码|发送验证码|请完成验证|滑块", label)
           for node in nodes for label in node_name(node)):
        raise RuntimeError("官服要求安全验证，请在 MuMu 完成验证。")
    return box


def account_role(account, uid, *, remember=False):
    """Only a completed password login may establish a local account/role association."""
    if not account or not uid or not os.environ.get("LOCALAPPDATA"):
        return "unknown"
    path = Path(os.environ["LOCALAPPDATA"]) / "TimekeeperOffice" / "account-roles-v1.sqlite3"
    if not remember and not path.is_file():
        return "unknown"
    key = sha256(("account:" + account).encode()).hexdigest()
    role = sha256(("role:" + uid).encode()).hexdigest()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS roles (account TEXT PRIMARY KEY, role TEXT NOT NULL)")
            if remember:
                db.execute("INSERT OR IGNORE INTO roles VALUES (?, ?)", (key, role))
            row = db.execute("SELECT role FROM roles WHERE account=?", (key,)).fetchone()
            if row:
                return "same" if row[0] == role else "other"
            if db.execute("SELECT 1 FROM roles WHERE role=? LIMIT 1", (role,)).fetchone():
                return "other"
    except (OSError, sqlite3.Error):
        raise RuntimeError("本机账号与角色关联记录无法读取或保存，请检查本机数据目录。") from None
    return "unknown"


def authenticate(args, account, password, open_panel, stop, emit, *, sdk_consent=False, cold_panel=None, preflight_sdk=False):
    initial = foreground(args)
    launched = not game_foreground(initial)
    if launched:
        launch_game(args)
    if not account:
        if official_sdk(foreground(args)):
            raise RuntimeError("当前停在官方登录页，请选择密码登录或先在游戏内登录。")
        return
    if not all(32 <= ord(ch) < 127 for ch in account + password):
        raise RuntimeError("此账号或密码需要系统输入法。请先在 MuMu 登录后使用当前会话。")
    native = official_sdk(foreground(args))
    saw_sdk = preflight_sdk or official_sdk(initial) or native
    recovered = False
    if not native:
        if (launched or saw_sdk) and cold_panel is not None:
            recovered = bool(saw_sdk)
            emit(message="官服登录窗口已切换，正在核对当前会话。" if recovered
                         else "已启动官服客户端，正在等待登录界面。")
            result = cold_panel()
        else:
            result = open_panel()
        if result == "verified-session":
            return result
        saw_sdk = True  # Both entry callbacks return only after observing the SDK.
    submitted = False
    saw_nodes = saw_fields = False
    visited = {}
    last_stage = None
    def progress(stage):
        nonlocal last_stage
        if stage != last_stage:
            emit(message=stage)
            last_stage = stage
    deadline = time.monotonic() + 100
    while not stop.is_set() and time.monotonic() < deadline:
        current = foreground(args)
        if not game_foreground(current):
            raise RuntimeError("官方账号登录已离开游戏，请在 MuMu 确认。")
        if not official_sdk(current):
            if submitted:
                progress("密码已提交，已离开官服登录页，正在核对游戏主界面。")
                return "password"  # The caller independently verifies the game home screen.
            if saw_sdk and not recovered and not saw_fields and cold_panel is not None:
                recovered = True
                progress("官服登录窗口在填写前关闭，正在核对是否已进入本单账号。")
                if cold_panel() == "verified-session":
                    return "verified-session"
                visited.clear()
                deadline = time.monotonic() + 100
                continue
            stop.wait(0.8)
            continue
        saw_sdk = True
        nodes = ui(args)
        if not nodes:
            if not saw_nodes:
                progress("官服登录窗口已打开，正在等待可读取的登录控件。")
            stop.wait(0.8)
            continue
        saw_nodes = True
        if sdk_other_device(nodes):
            if submitted:
                raise OtherDeviceLogin()
            raise RuntimeError("官服已有异地登录提示，无法归属于本次登录，已保留现场。")
        labels = "\n".join(label for n in nodes if not n.get("class", "").endswith("EditText")
                           for label in node_name(n))
        if re.search(r"安全验证|滑动验证|人机验证|图形验证码|请完成验证|拖动滑块", labels):
            raise RuntimeError("官服要求安全验证，请在 MuMu 完成验证。")
        if re.search(r"网络异常|网络连接失败|网络连接超时|服务器连接失败|服务维护中", labels):
            raise RuntimeError("官服登录页提示网络连接或服务器异常，已暂停本次登录。")
        if re.search(r"密码错误|账号或密码错误|登录失败|密码不正确|账号不存在", labels):
            raise RuntimeError("官服未接受这次登录，请在本机核对账号和密码。")
        if submitted and re.search(r"请.*同意|请.*勾选|安全验证|滑动验证|输入验证码", labels):
            raise RuntimeError("游戏要求本人完成协议或安全验证。请在 MuMu 完成后用当前会话继续。")
        fields = auth_fields(nodes)
        button = named(nodes, "登录", "登 录", "登　录", "登錄")
        if fields and button:
            box = agreement_box(nodes)
            if box and box.get("checked") == "false":
                if sdk_consent is not True or not password or submitted:
                    raise RuntimeError("官服登录页的协议尚未勾选。请在 MuMu 查看协议，或在本机委托中明确授权。")
                validate_consent_form(args, nodes)
        if fields and button and not submitted:
            saw_fields = True
            progress("已识别官服账号和密码输入框，正在填写本单凭据。")
            input_field(args, fields[0], account, False)
            fields = auth_fields(ui(args))
            if not fields or fields[0].get("text") != account:
                raise RuntimeError("官方表单中的账号与委托不一致，已停止登录。")
            input_field(args, fields[1], password, True)
            nodes = dismiss_password_ime(args, ui(args), account, stop)
            fields = auth_fields(nodes)
            button = named(nodes, "登录", "登 录", "登　录", "登錄")
            if not button or not fields or fields[0].get("text") != account:
                raise RuntimeError("官方登录表单已变化，请在 MuMu 确认。")
            box = agreement_box(nodes)
            if box and box.get("checked") == "false":
                if sdk_consent is not True or not password:
                    raise RuntimeError("本单尚未授权勾选官服协议，请在 MuMu 查看。")
                tap(args, validate_consent_form(args, nodes, account))
                nodes = ui(args)
                if validate_consent_form(args, nodes, account).get("checked") != "true":
                    raise RuntimeError("未核实本单授权的官服协议已勾选，已停止提交登录。")
                button = named(nodes, "登录", "登 录", "登　录")
                emit(message="已在官服核对并勾选本机委托授权的三份协议。")
            tap(args, button)
            submitted = True
            emit(message="已在官服提交密码登录，等待读取游戏主界面。")
            deadline = time.monotonic() + 60
        elif not submitted:
            for label in ("账号密码登录", "帐号密码登录", "密码登录", "使用密码登录",
                          "登录其他账号", "其他账号登录", "切换账号", "其他登录方式"):
                option = named(nodes, label)
                if option and option.get("selected") != "true":
                    count, last = visited.get(label, (0, 0))
                    now = time.monotonic()
                    if count >= 2:
                        continue
                    if count and now - last < 8:
                        break
                    progress("已识别官服账号选择或登录方式页，正在切换到密码表单。")
                    tap(args, option)
                    visited[label] = (count + 1, now)
                    break
        stop.wait(0.8)
    if stop.is_set():
        raise RuntimeError("已停止登录。")
    if submitted:
        raise RuntimeError("密码已提交，等待官服返回游戏超时，未核实登录成功。")
    if saw_fields:
        raise RuntimeError("已识别官服密码表单，未提交本单凭据。")
    if visited:
        raise RuntimeError("已在官服切换登录方式，但未出现账号和密码双输入框，本单未提交密码。")
    if saw_nodes:
        raise RuntimeError("官服页面可读取，但未识别到密码表单或切换入口，本单未提交密码。")
    if saw_sdk:
        raise RuntimeError("已打开官服登录窗口，但一直未读取到可见登录控件，本单未提交密码。")
    raise RuntimeError("未出现可核对的官服登录窗口，本单未提交密码。")
