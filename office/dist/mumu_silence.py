"""Run one M9A Syndrome of Silence expedition and verify the in-game result."""


def run_silence(c):
    def phase(state, message):
        c.phase("silence", state, message)

    def recognition(name):
        node = c.resource.get_node_data(name)
        if not node or not node.get("recognition"):
            raise RuntimeError("M9A 缺少无声综合征识别资源，请检查安装版本。")
        return node["recognition"]

    phase("running", "正在进入无声综合征并检查演绎进度。")
    results = ("SOSInformation", "SOSSummary")
    for name in (*results, "SOSMain", "SOSMainMenu", "SOSStop"):
        recognition(name)
    # Upstream normally aborts existing saves and loops into another expedition.
    # Split navigation, play and settlement into separate Maa jobs. A job's
    # overrides are local, so the preparation guards do not disable map play.
    _, hits = c.task("TheSyndromeOfSilence", {
        "SOSStop": {"action": "StopTask", "next": []},
        "SOSMainMenu": {"action": "DoNothing", "next": []},
    }, ("SOSMainMenu", "SOSStop"))
    if "SOSStop" in hits or "SOSMainMenu" not in hits:
        phase("unverified", "检测到已有演绎，已保留进度。" if "SOSStop" in hits else "未核实无声综合征入口。")
        return False

    phase("running", "正在按当前难度准备一局演绎，配器为管钟。")
    _, hits = c.task("SOSMainMenu", {
        "SOSMain": {"action": "DoNothing", "next": []},
        "SOSSelectNoise": {"action": {"param": {"custom_action_param": {"level": 0}}}},
        "SOSSelectInstrument": {"action": {"param": {"custom_action_param": {"instrument": "管钟"}}}},
    }, ("SOSMain",))
    if "SOSMain" not in hits:
        phase("unverified", "尚未识别演绎地图，已保留当前画面。")
        return False

    phase("running", "已入场，正在选择节点、处理事件并挑战战斗。")
    stops = {name: {"action": "StopTask", "next": []} for name in
             (*results, "SOSMainMenu", "SOSStart", "SOSStop", "SOSGiveup", "SOSSelectNoise")}
    # The recognizer for SOSStop is also used by SOSMainMenu. Keep it available,
    # but never invoke its original abort action.
    with c.battle_playback():
        c.task("SOSMain", stops)

    # StopTask may report an interrupted job. Verify the still-visible score
    # or journey summary separately before counting a settlement.
    markers = ["TKSilenceScore", "TKSilenceSummary"]
    nodes = {key: {"recognition": recognition(name), "action": "DoNothing", "next": []}
             for key, name in zip(markers, results)}
    _, hits = c.task("TKSilenceResult", {**nodes, "TKSilenceResult": {"next": markers, "timeout": 3500}}, markers)
    if not hits:
        phase("unverified", "未识别评分结算或旅途总结，结算次数待核对。")
        return False

    phase("done", "游戏已显示演绎结算，本次结算 1 局。")
    # Only handle the result screens of this expedition, then let the normal
    # home navigator return to the game homepage.
    c.task("TKSilenceExit", {
        "TKSilenceExit": {"next": ["FlagInSOSMainMenu", "HomeFlag"] +
                          ["[JumpBack]" + n for n in (*results, "SOSEnding", "SOS_Skip", "SOSContinue")],
                          "timeout": 6000},
        **{n: {"next": [], "max_hit": 5} for n in (*results, "SOSEnding", "SOS_Skip", "SOSContinue")},
    })
    if not c.home()[0]:
        c.phase("silenceReturn", "unverified", "已结算 1 局，返回游戏首页待核对。")
        return False
    c.phase("silenceReturn", "done", "已返回游戏首页。")
    return True
