"""First clears of CN permanent chapter 101, including its prerequisite tutorial."""
import re
import time

import numpy as np
from PIL import Image

from mumu_limbo import LimboUI, both, text_node
from mumu_story import star_at


# CN episode.json in prerequisite order (10121 follows 10102, 10120 follows 10113).
STAGES = (("恶童坏种", 8), ("胡椒博士", 0), ("走向新世界", 0), ("芝加哥营救", 8),
          ("利齿与黑酒", 8), ("玫瑰特派", 8), ("焦树林", 10), ("槲寄生", 10),
          ("证券狂欢", 0), ("混沌蝴蝶", 0), ("全速宝贝", 10), ("餐前甜点", 10),
          ("吹笛人", 0), ("暴雨眼", 10), ("地下密道", 10), ("天堂使徒", 10))
NAMES = tuple(name for name, _ in STAGES)
RAIL = [0, 526, 1280, 108]
DETAIL = [690, 50, 585, 235]
START = [825, 550, 451, 161]
CHAPTER = "在我们的时代里"
TITLE_RE = "|".join(NAMES)
SPEND = r"购买活性|补充活性|恢复活性|活性不足|是否消耗.{0,8}[纯粹]雨滴|[纯粹]雨滴不足|立即充值"
ROUND = r"回合\s*[:：]?\s*\d+\s*[/／]\s*\d+"

# The client defines cardItem1 at the right end (FightViewHandCard.calcCardPosX).
# These anchors are used only with the matching forced instruction from CN guide 101.
CARD_INSTRUCTIONS = (
    ("点击选择咒语|选择咒语.{0,5}即能召唤", 5, "tap"),
    ("长按咒语|查看对应的神秘术详情", 4, "hold"), ("再次点击.{0,3}选择咒语", 4, "tap"),
    ("旁侧的咒语融合|点击适合的咒语", 4, "tap"), ("是时候召唤仪式了", 3, "tap"),
    ("接下来看您的了", 5, "drag"), ("面对敌人的充足准备", 1, "tap"),
    ("请您引领我", 2, "tap"), ("听我吟诵咒语|见我召唤出至终", 3, "tap"),
    ("这将是一举两得|使用有灵感克制的咒语", 4, "tap"),
)
GUIDE_TALK = ("敌袭在即|重温一遍神秘学|将生成于此|显现了我们的行动次数|现在正是有利|"
              "做好了改变的准备|所有咒语的阶次|相同的咒语邻接|突破了敌人的围歼|"
              "感谢您勇敢|眼前的敌人似乎|司辰.{0,2}我们需要更多的准备|咒语最高可提升|"
              "做得很好|行动次数非常珍贵|在战场上权衡利弊|破坏了我的神秘术|"
              "这次我不会露出破绽|换另一种方式了|好痛喔|把耳朵给我洗干净|"
              "我现在蕴蓄|我能看得更高|听起来很危险|控制好界限|箱子要被它们搬去|"
              "我们得赶紧扭转战局|记得教员在课上|从对山岩|令旁侧的咒语融合|"
              "醉汉在逼近|敌人的灵感将显示|为队友做更多的准备")


def box_rec(pattern, box):
    x,y,w,h=map(int,box)
    x0,y0=max(0,x-12),max(0,y-9)
    return text_node(pattern,[x0,y0,min(1280,x+w+12)-x0,min(720,y+h+9)-y0])


def rail_mark(frame, box):
    """Chapter 101 has no separate Simple episodes. Its first normal star is orange."""
    if frame is None or abs(frame.shape[1]/frame.shape[0]-16/9)>.02:
        return None
    rgb=np.asarray(Image.fromarray(frame[:,:,2::-1]).resize((1075,605),Image.Resampling.BILINEAR))
    x,y,_,h=box
    # The focused rail item is larger and sits higher than its neighbours.
    left=x*1075/1280
    predictions=((56,473),(48,475),(40,484),(43,477))
    hits=set()
    for dx,sy in predictions:
        if sy>=(y+h)*605/720:
            continue
        hit=star_at(rgb,left+dx,sy,tolerance=7,advanced=True)
        if hit:
            if hit[1]=="lit":
                # DungeonMapEpisodeItem:_setStar uses #F77040 for normal and
                # #FF4343 for hard. A hard-mode star does not identify this slot.
                red,green,blue=map(int,rgb[hit[3],hit[2]])
                if green < 82 or green-blue < 20 or red-green < 42:
                    continue
            hits.add(hit[1])
    return hits.pop() if len(hits)==1 else None


def find(words, pattern, roi=None):
    for value, box in words:
        if roi:
            x,y,w,h=box
            if not (roi[0]<=x+w/2<roi[0]+roi[2] and roi[1]<=y+h/2<roi[1]+roi[3]):
                continue
        if re.search(pattern, value, flags=re.I):
            return value,box
    return None


class ChapterUI(LimboUI):
    def __init__(self, commission):
        super().__init__(commission)
        self.unverified=set()
        self.selected_map_mark=None
        self.story_tab_opened=False
        self.directory_swipes=0

    def navigate(self, words):
        # SelectCombatStage maps chapters 1–7 to volume 1 (生者与余众).
        # The top story/volume breadcrumb is different from the bottom story tab.
        cards={n:{"type":"TemplateMatch","param":{"roi":[0,90,1280,460],"template":"Combat/"+f,"threshold":.91}}
               for n,f in (("ChOne","MainChapter_1Enter.png"),("Volume","MainStoryChapter_1.png"))}
        cards["Home"]=self.source("EnterTheShow")
        found=self.match(cards,350)
        if found and self.do(cards[found],delay=900):
            if found=="Home":
                self.story_tab_opened=False
                self.directory_swipes=0
            return {"Home":"从主页入场", "Volume":"打开第一卷「生者与余众」", "ChOne":"打开第一章「在我们的时代里」"}[found]
        hub=self.source("EnterTheShowFlag")
        if not self.match({"ChapterHub":hub},350):
            return None
        chapter=find(words,"^"+CHAPTER+"$",[0,90,1280,460])
        if chapter and self.do(both(box_rec(CHAPTER,chapter[1]),hub),delay=800):
            return "从故事目录打开第一章"
        if not self.story_tab_opened:
            if self.do(both(self.source("ShowClickStory"),hub),delay=900):
                self.story_tab_opened=True
                return "切换至常驻故事目录"
        other=find(words,"旅行归来|故事的根须|未选择的路",[0,88,1257,62])
        if other and self.do(both(box_rec(other[0],other[1]),hub),delay=900):
            return "从其他卷返回常驻故事总目录"
        if self.directory_swipes<4:
            # Earlier chapters/volumes sit to the left. Never swipe a game map
            # or a promotional banner to seek content beyond the directory.
            swipe=self.c.resource.get_node_data("SwipeLeftForChapter")["action"]
            if self.do(hub,swipe,800):
                self.directory_swipes+=1
                return "在常驻故事目录查找第一卷和第一章"
        return None

    def focused_mark(self, name, words):
        focused=find(words,"^"+name+"$",RAIL)
        if focused:
            a,b=(rail_mark(self.screen(),focused[1]) for _ in range(2))
            if a==b:
                return a
        return None

    def login_popup(self,words):
        from mumu_daily import calendar_dismiss
        if find(words,"点击进行转动"):
            from mumu_daily import wheel_popup
            wheel=wheel_popup()
            if self.do(wheel["recognition"],wheel.get("action","Click"),1850):
                return "播放点唱机外观预告动画"
        if find(words,"阅读的一隅|阅读的|大英图书馆|组合售价"):
            from mumu_daily import library_offer_close
            offer=library_offer_close()
            if self.do(offer["recognition"],offer.get("action","Click"),900):
                return "关闭大英图书馆联动活动弹窗"
        if find(words,"明日可领|明天可领|明日领取|签到奖励已全部领取|本期签到已完成"):
            node=calendar_dismiss()["TKCloseCheckInFinished"]
            if self.do(node["recognition"],node["action"],900):
                return "关闭已签到活动日历"
            # CN 4.1 "亚特兰蒂斯谋杀案·下" has its own X lower than the shared close template.
            finished=both(text_node("明日可领",[117,280,800,260]),text_node("谋杀案|特兰蒂斯",[48,90,620,160]),
                          text_node("独一律",[165,544,600,88]))
            if self.do(finished,{"type":"Click","param":{"target":[1174,127,14,14]}},900):
                return "关闭已签到活动日历"
        if find(words,"获得物品|获得奖励|签到|生日快乐"):
            names=("ObtainedAwards","SignInReward","AccumulatedSignIn","BirthdayReward")
            state=self.match({n:self.source(n) for n in names},500)
            if state:
                node=self.c.resource.get_node_data(state)
                if self.do(node["recognition"],node.get("action","Click"),800):
                    return "处理登录奖励"
        if find(words,"月历|今日奖励|累计签到|REWARD"):
            node=calendar_dismiss()["TKCloseCalendar"]
            if self.do(node["recognition"],node["action"],1000):
                return "已点签到月历外侧，继续核对游戏画面"
        promotion=find(words,"限时礼包|活动公告|充值购买|付费解锁|活动预告|限时招募")
        if promotion and self.do(both(self.source("ClosePage"),box_rec(promotion[0],promotion[1])),delay=800):
            return "关闭活动弹窗"
        return None

    def words(self):
        if not self.match({"ChapterWords":text_node(r".+")},750):
            return []
        return [(re.sub(r"\s+","",r.text),list(r.box)) for r in self.result("ChapterWords").filtered_results
                if r.score>=.65 and r.text.strip()]

    def screen(self):
        job=self.c.tasker.controller.post_screencap().wait()
        return job.get() if job.succeeded else None

    def click_word(self, word, action="Click", delay=550):
        value,box=word
        return self.do(box_rec(r"\s*".join(map(re.escape,value)),box),action,delay)

    def tutorial(self, words):
        for expression, index, kind in CARD_INSTRUCTIONS:
            word=find(words,expression)
            if not word:
                continue
            # At 1280 the CN reference canvas scales 185 layout units to ~123 px.
            x=round(1260-(index-.5)*185*2/3)
            point=[x,626,3,3]
            if kind=="drag":
                act={"type":"Swipe","param":{"begin":point,"end":[x+247,626,3,3],"duration":650}}
            elif kind=="hold":
                act={"type":"LongPress","param":{"target":point,"duration":900}}
            else:
                act={"type":"Click","param":{"target":point}}
            if self.click_word(word,act):
                return "教学指引"
        word=find(words,GUIDE_TALK)
        if word and self.click_word(word):
            return "教学对话"
        return None

    def next_map(self, words, confirmed):
        entries=[(value,box) for value,box in words if value in NAMES and find([(value,box)],"^"+value+"$",RAIL)]
        if not entries:
            return None
        frames=(self.screen(),self.screen())
        visible={}
        for name,box in entries:
            a,b=(rail_mark(frame,box) for frame in frames)
            visible[name]=a if a==b else None
        # Later confirmed clears prove prerequisite completion. A merely visible
        # or locked level never advances the checkpoint.
        for name in reversed(NAMES):
            if visible.get(name)=="lit":
                confirmed.update(NAMES[:NAMES.index(name)+1])
                break
        if NAMES[-1] in confirmed:
            return "complete"
        target=next((name for name in NAMES if name not in confirmed and name not in self.unverified),None)
        if target is None:
            return "unverified"
        word=next((p for p in entries if p[0]==target),None)
        if word and self.click_word(word):
            # Focus can hide the exact rail art used for this observation.
            # Keep only the two-frame reading for the stage just selected.
            self.selected_map_mark=(target,visible[target])
            return target
        # Locate the next level without crossing into another chapter.
        left=min(NAMES.index(name) for name,_ in entries)
        forward=NAMES.index(target)>=left
        start,end=(870,390) if forward else (390,870)
        swipe={"type":"Swipe","param":{"begin":[start,586,6,6],"end":[end,586,6,6],"duration":550}}
        return "翻阅第一章地图" if self.click_word(entries[0],swipe,700) else None


def run_chapter(commission):
    """Return true only with an observable final clear; no repeat, currency refill or deep sleep."""
    from mumu_dialogue import Dialogue
    ui=ChapterUI(commission)
    dialogue=Dialogue(ui)
    confirmed=set()
    progress={"chapter":1,"confirmedStages":[],"lastStage":"","wins":0,"dialogs":0}
    commission.chapter_progress=progress
    selected=None
    entered=None
    won=None
    auto_pressed=False
    started_at=None
    last=None
    repeats=0
    unknown=0
    popup_attempts=0
    def report(message,state="running"):
        progress["confirmedStages"]=[n for n in NAMES if n in confirmed]
        commission.phase("chapterOne",state,message)

    def pending(message):
        report(message,"unverified")
        return False

    report("正在核对第一章、序章引导及账号已完成的进度。")
    with commission.battle_playback():
        until=time.monotonic()+3*3600
        while time.monotonic()<until and not commission.stop.is_set():
            words=ui.words()
            action=ui.login_popup(words)
            if action:
                popup_attempts+=1
                if popup_attempts>8:
                    return pending("活动或登录弹窗持续出现，请核对最近一个已处理的窗口。")
                report(action)
                continue
            popup_attempts=0
            if find(words,SPEND):
                return pending("游戏提示需补充资源，当前关尚未结算。")
            if find(words,"战斗失败|作战失败", [330,0,900,325]):
                return pending("本次战斗未胜利，请核对编队。")
            if find(words,"司辰.{0,5}姓名|输入.{0,4}昵称|输入.{0,4}名字"):
                return pending("游戏正在要求首次命名，请由号主确认名称。")
            # The caller has already submitted/verified the requested account. Do
            # not follow the upstream StartGame.next chain through arbitrary popups.
            if started_at is None and ui.match({"ChapterLoginTitle":ui.source("StartGame")},350):
                data=commission.resource.get_node_data("StartGame")
                if ui.do(data["recognition"],data["action"],delay=1600):
                    started_at=time.monotonic()
                    report("已在游戏标题页点击开始，等待登录后的第一章或序章画面。")
                    continue
            detail=find(words,"^(?:"+TITLE_RE+")$",DETAIL)
            start=find(words,"^(?:开始行动|进入剧情|继续剧情|阅读剧情)$",START)
            victory=find(words,r"胜利|VICTORY",[575,0,680,300])
            continue_story=find(words,"^继续剧情$",[400,250,870,465])
            if victory:
                if entered and won!=entered:
                    progress["wins"]+=1
                    won=entered
                    report(entered+" · 已核对战斗胜利，正在核对后续剧情。")
                if ui.click_word(victory):
                    action="退出胜利结算"
            if not action:
                action=ui.tutorial(words)
            if not action and detail and start:
                name=detail[0]
                cost=dict(STAGES)[name]
                mark=ui.focused_mark(name,words)
                if not continue_story and mark=="lit":
                    confirmed.update(NAMES[:NAMES.index(name)+1])
                    if name==NAMES[-1]:
                        progress["lastStage"]=name
                        report("已核实第一章末关「天堂使徒」的故事通关星标。","done")
                        return True
                    if ui.do(ui.source("BackButton")):
                        entered=None
                        report(name+" · 已有故事通关星标，继续核对下一关。")
                        continue
                if entered==name and not continue_story:
                    return pending(name+" · 已尝试入场，尚未核实通关星标，保留本次现场。")
                if continue_story:
                    if ui.click_word(continue_story):
                        entered=name
                        action=name+" · 继续剧情"
                elif name in confirmed or selected!=name:
                    if ui.do(ui.source("BackButton")):
                        action="从关卡详情回到地图核对首通进度"
                else:
                    replay=find(words,r"(?:行动|开始|战斗)?复现|重播剧情",[793,480,481,233])
                    fresh=find(words,r"^(?:该关卡|当前关卡)?(?:尚未通关|未通关|未曾通关)$",[692,70,563,470])
                    observed_dim=mark=="dim" or (mark is None and ui.selected_map_mark==(name,"dim"))
                    if replay or (not observed_dim and not fresh):
                        # Open the detail for inspection without launching it.
                        # A later positive star can still establish this prerequisite.
                        ui.unverified.add(name)
                        if ui.do(ui.source("BackButton")):
                            report(name+" · 已看到复现入口或未核实暗星，继续浏览后续星标。")
                            continue
                        return pending(name+" · 缺少可靠首通证据，已保留关卡详情。")
                    if cost and (not find(words,rf"^[-−－]{cost}$",[835,550,218,152]) or find(words,"厄险",[1020,202,254,171])):
                        return pending(name+" · 故事难度或活性消耗待核实。")
                    if ui.do(both(box_rec(start[0],start[1]),box_rec(name,detail[1]))):
                        entered=name
                        won=None
                        auto_pressed=False
                        action=name+" · 开始行动"
            if not action and entered and start and not detail:
                formation=ui.source("TeamlistOff")
                if ui.do(both(box_rec(start[0],start[1]),formation)):
                    action="确认本关编队"
            if not action and not detail and not start:
                result=ui.next_map(words,confirmed)
                if result=="unverified":
                    return pending("已核对可见关卡，尚未确认第一章末关通关或待挑战星标。")
                if result=="complete":
                    progress["lastStage"]=NAMES[-1]
                    report("已核实第一章末关「天堂使徒」通关星标。","done")
                    return True
                if result:
                    if result in NAMES:
                        selected=result
                        progress["lastStage"]=result
                    action="定位 "+result
            if not action:
                probes=dialogue.probes()
                state=ui.match(probes,450) if probes else None
                if state and dialogue.act(state):
                    progress["dialogs"]+=1
                    action="推进剧情"
            if not action:
                hud=find(words,ROUND,[0,0,290,180]) or find(words,"敌我情报",[0,0,260,160])
                if hud:
                    # Some first clears have no auto-play unlock yet. The rightmost
                    # card is always cardItem1; the battle HUD is rechecked per play.
                    auto=both({"type":"TemplateMatch","param":{"template":"limbo-auto-idle.png","roi":[1070,12,80,65],"threshold":.97,"green_mask":True}},box_rec(hud[0],hud[1]))
                    stable=(not auto_pressed and ui.match({"AutoIdle":auto},250) and
                            not commission.stop.wait(.27) and ui.match({"AutoIdle":auto},250) and
                            not commission.stop.wait(.41) and ui.match({"AutoIdle":auto},250))
                    if stable and ui.do(auto):
                        auto_pressed=True
                        action="开启自动战斗"
                    elif auto_pressed:
                        commission.stop.wait(1)
                        action="等待自动战斗"
                    elif ui.click_word(hud,{"type":"Click","param":{"target":[1200,626,6,6]}},850):
                        action="战斗出牌"
            if not action:
                action=ui.navigate(words)
            if not action:
                unknown+=1
                loading=started_at is not None and time.monotonic()-started_at<90
                if unknown>=4 and not loading:
                    return pending("当前游戏画面未能识别，保留在最近的关卡或引导步骤。")
                commission.stop.wait(1)
                continue
            unknown=0
            signature=(action,tuple(word[0] for word in words))
            if signature==last:
                repeats+=1
            else:
                repeats=0
            if repeats>=(60 if action=="等待自动战斗" else 12):
                return pending(action+" · 相同画面持续出现，请核对该步骤。")
            if last is None or last[0]!=action:
                report(action)
            last=signature
    return pending("本次委托已停止或超过章节执行时限。")
