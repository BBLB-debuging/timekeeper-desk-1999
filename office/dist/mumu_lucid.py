"""Run the four Lucidscape fragments with M9A's CN resources and local receipts."""
from mumu_limbo import LimboUI, both, text_node
from mumu_login import authenticate, foreground, game_foreground, official_sdk

# Score labels and stage offsets in M9A's custom/reco/lucidscape.py.
FRAGMENTS = ((221,510,200),(644,542,200),(486,272,150),(982,410,150))


class Unverified(RuntimeError):
    pass


class BattleLost(Unverified):
    pass


class LucidUI(LimboUI):
    formation_slots = [(475,87),(646,147),(812,119),(979,87)]

    def source(self,name):
        if name in ("LimboActionFlag_1","LimboActionFlag_2"):
            name="LucidscapeCombatStartFlag"
        return super().source(name)

    def require(self,success,message):
        if not success:
            raise Unverified(message)

    def buff_prompt(self, button):
        roi=[700,385,212,85] if button=="确认" else [340,385,248,85]
        return both(text_node("^"+button+"$",roi),text_node("当前编队未装备梦境增益.{0,3}是否开始行动",[280,269,738,90]),
                    text_node("^提示$",[550,167,184,76]))

    def enter(self):
        formation=both(self.source("LucidscapeCombatStartFlag"),text_node("A级认证|级认证",[40,164,390,174]),
                       text_node("附加条件",[32,317,330,85]))
        states={"BuffPrompt":self.buff_prompt("取消"),"Defeat":self.source("LucidscapeFailed"),
                "Report":both(self.source("LucidscapeSkip"),text_node("最佳.{1,4}位",[677,142,543,132]),
                              text_node("出战次数",[619,292,220,96])),
                "Formation":formation,"Detail":self.source("LucidscapeAwards"),"Overview":self.source("FlagInLucidscape"),
                "Hub":self.source("LucidscapeEntry"),"Show":self.source("ArtificialSleepwalking"),
                "Home":self.source("HomeFlag")}
        for _ in range(10):
            state=self.match(states,6500)
            self.require(state,"未识别游戏首页、人工梦游入口或醒梦域地图。")
            if state=="Overview":
                return
            if state=="Report":
                self.require(self.do(states[state],delay=1000),"醒梦域末战战报尚未退出。")
                states["ReportBlank"]=self.source("LucidscapeClickBlank")
            elif state=="BuffPrompt":
                self.require(self.do(states[state],delay=700),"未退出原出战确认。")
            elif state in ("Detail","Formation"):
                self.require(self.do(both(self.source("BackButton"),states[state])),"无法从片段返回总览。")
            elif state=="Home":
                self.require(self.do(both(self.source("EnterTheShow"),states[state]),delay=1300),"未找到入场。")
            else:
                self.require(self.do(states[state],delay=1600),"未进入醒梦域。")
        raise Unverified("未到达醒梦域总览。")

    def score(self,floor):
        x,y,maximum=FRAGMENTS[floor-1]
        rec=text_node(rf"^\s*\d{{1,3}}\s*/\s*{maximum}\s*$",[x-12,y-7,117,37])
        # The overview animates scores from zero when opened or revisited.
        previous=None
        for _ in range(4):
            if self.c.stop.wait(0.75):
                raise InterruptedError
            if self.match({"Score":rec},2500):
                value=int(self.result("Score").best_result.text.split("/")[0].strip())
                if value==previous and value<=maximum:
                    return value,rec
                previous=value
        raise Unverified(f"片段 {floor} 当前得分尚未稳定。")

    def panel(self,total=False):
        node="LucidscapeFlagInTotalAwards" if total else "LucidscapeFlagInAwards"
        panel=self.source(node)
        source=self.source("FlagInLucidscape" if total else "LucidscapeAwards")
        if total and self.hidden_total_reward():
            return None
        action=self.c.resource.get_node_data("LucidscapeTotalAwards" if total else "LucidscapeAwards")["action"]
        self.require(self.do(source,action,900) and self.match({"Panel":panel},4000),"酬劳页尚未识别。")
        claim=both(text_node(r"^领\s*取$",[873,163,308,407]),panel)
        inactive=both(self.source("LucidscapeTotalAwardsCompleted" if total else "LucidscapeNoAwards"),panel)
        award=self.source("ObtainedAwards")
        earned=0
        for _ in range(16):
            state=self.match({"Claim":claim,"Empty":inactive},3500)
            if state=="Empty":
                close=self.c.resource.get_node_data("LucidscapeNoAwards")["action"]
                self.require(self.do(panel,close,850),"未能退出酬劳页。")
                return earned
            self.require(state=="Claim" and self.do(claim,delay=350),"未核实酬劳领取状态。")
            self.require(self.match({"Payout":award},5500),"已提交领取，游戏发奖待核对。")
            earned+=1
            self.c.phase(self.c.current_phase,"running",f"本页已核实 {earned} 次发奖。")
            self.require(self.do(award,delay=850),"游戏发奖弹窗未关闭。")
        raise Unverified("领取次数超过本页预期。")

    def hidden_total_reward(self):
        # WeekWalk_2HeartLayerView hides the one-time button when both the
        # claimable and unfinished counts are zero. Recognize the settled,
        # full-score overview and the empty slot on two independent frames.
        from PIL import Image
        import numpy as np
        marks=[self.source("FlagInLucidscape"), text_node("本期规则",[1130,78,132,51])]
        for x,y,maximum in FRAGMENTS:
            marks.append(text_node(f"^{maximum}\\s*/\\s*{maximum}$",[x-12,y-7,117,37]))
        for _ in range(2):
            if not self.match({"Overview":both(*marks)},2000):
                return False
            job=self.c.tasker.controller.post_screencap().wait()
            frame=job.get() if job.succeeded else None
            if frame is None or getattr(frame,"ndim",0)!=3 or abs(frame.shape[1]/frame.shape[0]-16/9)>0.05:
                return False
            img=np.asarray(Image.fromarray(frame[:,:,:3]).resize((1280,720),Image.Resampling.BILINEAR))
            slot=img[625:681,446:530].max(axis=2)
            title=img[638:670,281:426].max(axis=2)
            if np.percentile(title,95)<75 or np.percentile(slot,99)>43 or (slot>75).sum()>3:
                return False
            if self.c.stop.wait(0.8):
                raise InterruptedError
        return True

    def fight_half(self,floor,half):
        key=f"lucid{floor}h{half}"
        marker=self.source(f"LucidscapeStageFlag0{half}")
        x,y=(320,445) if half==1 else (990,300)
        self.c.phase(key,"running",f"片段 {floor} 第 {half} 战，核对第 {half} 编队。")
        self.require(self.do(both(marker,self.source("LucidscapeAwards")),{"type":"Click","param":{"target":[x,y,2,2]}},850),
                     "未能选择已识别的醒梦半场。")
        ready=self.source("LucidscapeCombatStartFlag")
        self.require(self.match({"Ready":ready},5000) and self.team(half),"编队或出战页待核对："+self.last_check)
        self.require(self.do(both(ready,self.source("TeamlistOff")),delay=800),"未确认开始行动。")
        warning=self.buff_prompt("确认")
        if self.match({"NoBuff":warning},1800):
            self.require(self.do(warning,delay=1000),"梦境增益确认页发生变化。")
        self.c.phase(key,"running",f"片段 {floor} 第 {half} 战已提交，正在等待战斗结算。")
        with self.c.battle_playback():
            outcome=self._wait_for_outcome(None,False,{"Victory":self.source("LucidscapeVictory"),"Defeat":self.source("LucidscapeFailed")})
        if outcome=="defeat":
            self.c.phase(key,"failed",f"片段 {floor} 第 {half} 战已核实战败。")
            raise BattleLost(f"片段 {floor} 第 {half} 战战败，请调整第 {half} 编队后继续。")
        self.require(outcome=="victory","本场胜负待核实，已保留现场。")
        self.c.phase(key,"done",f"片段 {floor} 第 {half} 战已核实胜利。")
        self.c.phase(f"lucid{floor}","running",f"片段 {floor} 第 {half} 战已胜，正在返回地图。")
        self.close_victory()

    def close_victory(self):
        pages={"Map":self.source("LucidscapeAwards"), "Victory":self.source("LucidscapeVictory"),
               "Skip":self.source("LucidscapeSkip"), "Blank":self.source("LucidscapeClickBlank")}
        for _ in range(5):
            state=self.match(pages,10000)
            if state=="Map":
                return
            self.require(state and self.do(pages[state],delay=1000),"已记录胜利，结算页退出待核实。")
        raise Unverified("已记录胜利，返回片段地图待核实。")

    def total_rewards(self):
        self.c.phase("lucidRewards","running","正在核对醒梦域首通酬劳。")
        earned=self.panel(total=True)
        message=("四层满分，已核实首通酬劳入口已收起，本次无需领取。" if earned is None
                 else f"总酬劳已核对，发奖 {earned} 次。")
        self.c.phase("lucidRewards","done",message)

    def fragment(self,floor):
        phase=f"lucid{floor}"
        self.c.phase(phase,"running",f"正在核对醒梦片段 {floor} 进度。")
        points,rec=self.score(floor)
        action=self.c.resource.get_node_data("LucidscapeStageSelect")["action"]
        self.require(self.do(both(rec,self.source("FlagInLucidscape")),action,1600),"未进入目标片段。")
        self.require(self.match({"Detail":self.source("LucidscapeAwards")},6500),"未识别目标片段页。")
        fought=set()
        states={"Finished":self.source("LucidscapeFinish"),"Second":self.source("LucidscapeStageFlag02"),
                "First":self.source("LucidscapeStageFlag01")}
        for _ in range(3):
            # MAP FINISH animates in after both numbered markers. Never open a
            # completed half while waiting for the overlay to settle.
            if self.c.stop.wait(3): raise InterruptedError
            state=self.match({"Finished":states["Finished"]},1000) or self.match(states,4500)
            if state=="Finished":
                break
            self.require(points<FRAGMENTS[floor-1][2],"片段已满分，等待地图完成标记。")
            self.require(state,"片段关卡进度待核实。")
            half=2 if state=="Second" else 1
            self.require(half not in fought,"已记录本场胜利，地图尚未更新。")
            self.fight_half(floor,half)
            fought.add(half)
        else:
            raise Unverified("未核实本片段完成标记。")
        self.c.phase(phase,"running",f"片段 {floor} 已通关，正在核对本层酬劳。")
        paid=self.panel()
        try:
            self.enter()
            after,_=self.score(floor)
        except Unverified as err:
            raise Unverified(f"片段 {floor} 已通关，本层发奖 {paid} 次。{err}") from err
        self.c.phase(phase,"done",f"片段 {floor} 通关，积分 {points} → {after}，本层发奖 {paid} 次。")


def run_lucid(c,credentials):
    ui=LucidUI(c)
    try:
        c.emit(state="running",message="已开始醒梦域委托。")
        c.phase("login","running","正在核对醒梦域委托的游戏会话。")
        account=credentials.pop("account","")
        password=credentials.pop("password","")
        authenticate(c.args,account,password,c.open_panel,c.stop,c.emit,
                     sdk_consent=credentials.pop("sdkConsent",False),cold_panel=c.cold_login_panel)
        if account:
            ui.require(c.home(allow_title=True)[0],"登录后未核实游戏首页。")
        active=foreground(c.args)
        ui.require(game_foreground(active) and not official_sdk(active),"请先进入官服游戏。")
        c.playback.watch_login=True
        c.phase("login","done","已进入官服游戏会话。")
        c.phase("lucidscape","running","正在进入人工梦游的醒梦域。")
        ui.enter()
        for floor in range(1,5):
            ui.fragment(floor)
        ui.total_rewards()
        c.phase("lucidscape","running","已核对首通酬劳，正在返回首页。")
        ui.require(c.home()[0],"已检查首通酬劳，返回首页待核实。")
        c.phase("lucidscape","done","四个醒梦片段及本期酬劳均已核对，已返回首页。")
        c.emit(state="done",message="四个醒梦片段及酬劳已核实。")
    except InterruptedError:
        c.emit(state="stopped",message="已停止醒梦域委托，已核实的结算保留。")
    except BattleLost as err:
        try:
            ui.enter()
            ui.total_rewards()
        except Unverified as reward_error:
            c.phase("lucidRewards","unverified",str(reward_error))
        except InterruptedError:
            c.emit(state="stopped",message=f"{err} 已停止核对首通酬劳。")
            return
        c.phase("lucidscape","failed",str(err))
        c.emit(state="incomplete",message=str(err))
    except RuntimeError as err:
        c.phase(c.current_phase,"unverified",str(err))
        c.emit(state="incomplete",message=str(err))
    finally:
        credentials.clear()
