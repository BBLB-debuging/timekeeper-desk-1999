"""Advance the visible CN story player, including a locked skip and prologue summaries."""
import re
import time

from mumu_limbo import both, text_node


TOOLBAR = text_node(r"^(?:自\s*动|AUTO)(?:\s*AUTO)?$", [775, 0, 490, 103])
SKIP = text_node(r"^(?:跳\s*过|SKIP)(?:\s*SKIP)?$", [978, 0, 290, 115])
SKIP_QUESTION = text_node(r"(?:确定|确认|是否).{0,4}跳过.{0,6}(?:剧情|故事|动画)", [150, 135, 980, 315])
CONFIRM = both(text_node(r"^(?:确认|确定)$", [610, 345, 366, 194]), SKIP_QUESTION)
SPEECH = text_node(r"[\u3400-\u9fff].{2,}", [52, 506, 1160, 193])
REPLY_ROI = [330, 130, 883, 376]
REPLY_LINES = text_node(r"[\u3400-\u9fff].{0,50}[？?。！!…]$", REPLY_ROI)
BLOCKED = text_node(r"^(?:开始行动|开始战斗|敌我情报|购买|立即购买|确认购买|充值|补充活性|恢复活性|登录|确认支付)$|"
                    r"(?:消耗|购买).{0,6}(?:雨滴|活性|糖果)", [0, 0, 1280, 720])
# Short unique anchors from the seven CN story_prologue_synopsis entries. The synopsis
# view accepts a tap on its text/background after a skip confirmation.
SYNOPSES = ("误抓了两位基金会成员", "转念即至.{0,6}软盘赶到了战场", "星锑临时同意",
            "她们又一次遭到了重塑之手", "识破了星锑的光学", "迷障泡泡球放跑了星锑", "独自留在箱子里消化真相")
SUMMARY = text_node("|".join(SYNOPSES), [60, 125, 1160, 495])


def choose_reply(rows):
    """Find a vertically spaced column of answer buttons, excluding wrapped subtitle lines."""
    candidates = sorted(((r.text.strip(), tuple(r.box)) for r in rows
                         if r.score >= .86 and 9 <= r.box[3] <= 58), key=lambda item: item[1][1])
    if not 2 <= len(candidates) <= 4 or len({label for label, _ in candidates}) != len(candidates):
        return None
    for (_, box), (_, following) in zip(candidates, candidates[1:]):
        x, y, w, h = box
        xx, yy, ww, hh = following
        aligned = min(abs(x-xx), abs(x+w/2-xx-ww/2)) <= 42
        if not aligned or not h + 12 <= yy-y <= 145 or abs(h-hh) > 14:
            return None
    return candidates[0]


class Dialogue:
    def __init__(self, ui):
        self.ui = ui
        self.retry_skip_at = 0
        self.repeated = 0
        self.last = None

    def probes(self):
        probes = {"DialogueConfirm": CONFIRM, "DialogueSummary": SUMMARY}
        if time.monotonic() >= self.retry_skip_at:
            probes["DialogueSkip"] = SKIP
        probes.update({"DialogueReply": both(REPLY_LINES, TOOLBAR), "DialogueLine": both(SPEECH, TOOLBAR)})
        return probes

    def _tracked_tap(self, key, target, context, box):
        # OCR a second time at the same location inside the action, so a transition
        # between detection and input cannot turn yesterday's dialogue into a map click.
        signature = (key, target)
        self.repeated = self.repeated + 1 if signature == self.last else 1
        self.last = signature
        if self.repeated > 4:
            return False
        x,y,w,h = box
        roi = [max(0,x-8),max(0,y-7),min(w+16,1280-max(0,x-8)),min(h+14,720-max(0,y-7))]
        return self.ui.do(both(text_node("^"+re.escape(target)+"$", roi), context), delay=450)

    def act(self, state):
        if state not in self.probes() or self.ui.match({"DialogueBlocked":BLOCKED}, 150):
            return False
        if state in ("DialogueConfirm", "DialogueSummary", "DialogueSkip"):
            if not self.ui.do(self.probes()[state], delay=750):
                return False
            self.last = None
            # A locked skip button can remain visible and merely show a toast.
            self.retry_skip_at = time.monotonic() + (12 if state == "DialogueSkip" else 0)
            return True
        if state == "DialogueReply" and self.ui.match({"ReplyText": REPLY_LINES}, 350):
            reply = choose_reply(self.ui.result("ReplyText").filtered_results)
            if reply:
                label, box = reply
                return self._tracked_tap(state, label, TOOLBAR, box)
        if not self.ui.match({"SpeechText": SPEECH}, 350):
            return False
        lines = [r for r in self.ui.result("SpeechText").filtered_results if r.score >= .86]
        if not lines:
            return False
        line = max(lines, key=lambda r: len(r.text))
        return self._tracked_tap("DialogueLine", line.text.strip(), TOOLBAR, line.box)
