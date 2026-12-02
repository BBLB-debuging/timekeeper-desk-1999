import sys
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dist"))
import mumu_login as login


class OfficialLoginTest(unittest.TestCase):
    def test_verified_foreground_skips_sdk_and_password_for_all_entry_paths(self):
        game = login.GAME + "/.GamePlayerActivity"
        for start, native, callback in [(game, game, "warm"), ("launcher", game, "cold"),
                                        (login.SDK_FORM, game, "cold"), (login.SDK_FORM, login.SDK_FORM, "recover")]:
            with self.subTest(callback=callback, start=start):
                panel = Mock(return_value="verified-session")
                cold = Mock(return_value="verified-session")
                with (patch.object(login, "foreground", side_effect=[start, native, game]),
                      patch.object(login, "launch_game"), patch.object(login, "ui") as form,
                      patch.object(login, "input_field") as fill, patch.object(login, "tap") as tap):
                    result = login.authenticate(None, "test-user", "test-pass", panel, threading.Event(),
                                                Mock(), cold_panel=cold)
                self.assertEqual(result, "verified-session")
                (panel if callback=="warm" else cold).assert_called_once_with()
                (cold if callback=="warm" else panel).assert_not_called()
                for operation in (form, fill, tap):
                    operation.assert_not_called()

    def test_account_role_only_learns_after_confirmed_login_and_keeps_prior_binding(self):
        with TemporaryDirectory() as folder, patch.dict(login.os.environ, LOCALAPPDATA=folder):
            account, uid = "demo-user", "876543210"
            self.assertEqual(login.account_role(account, uid), "unknown")
            self.assertEqual(list(Path(folder).iterdir()), [])
            self.assertEqual(login.account_role(account, uid, remember=True), "same")
            self.assertEqual(login.account_role(account, uid), "same")
            self.assertEqual(login.account_role("second-user", uid), "other")
            self.assertEqual(login.account_role(account, "765432109", remember=True), "other")
            self.assertEqual(login.account_role(account, None), "unknown")
            self.assertEqual(login.account_role(account, uid), "same")
            data = next(Path(folder).rglob("*.sqlite3")).read_bytes()
            self.assertNotIn(account.encode(), data)
            self.assertNotIn(uid.encode(), data)

    def test_checked_password_form_hides_ime_then_finds_the_moved_login_button(self):
        prefix=login.GAME+":id/"
        account={"class":"android.widget.EditText","text":"demo","resource-id":prefix+"shenlan_edittext_id"}
        password={**account,"text":"••••","password":"true","focused":"true"}
        before={"text":"登录","resource-id":prefix+"loginBtn","bounds":"[470,400][800,450]"}
        after={**before,"bounds":"[470,580][800,620]"}
        consent=self.checkbox("shenlan_indexfragment_checkbox_id","true")
        def form(button): return [account,password,button,consent]
        for scenario in ("hidden","visible","account-changed","focus-moved","other-window","still-visible"):
            with self.subTest(scenario=scenario):
                tapped=[]; activity=[login.SDK_FORM]; back=[]; reads=[0]
                def command(_, *cmd):
                    if cmd==("shell","input","keyevent","4"):
                        back.append(4);return ""
                    self.assertEqual(cmd,("shell","dumpsys","input_method"))
                    reads[0]+=1
                    return "mShowRequested=true mInputShown="+("true" if scenario!="hidden" and (not back or scenario=="still-visible") else "false")
                def inspect(_):
                    if back:
                        nodes=form(after)
                        if scenario=="account-changed": nodes[0]={**account,"text":"different"}
                        return nodes
                    if reads[0] and scenario=="focus-moved":return [account,{**password,"focused":"false"},before,consent]
                    if reads[0] and scenario=="other-window":activity[0]=login.GAME+"/.GamePlayerActivity"
                    return form(before)
                def submit(_, button):
                    tapped.append(button);activity[0]=login.GAME+"/.GamePlayerActivity"
                stop=Mock();stop.is_set.return_value=False;stop.wait.return_value=False
                with (patch.object(login,"adb",side_effect=command),patch.object(login,"ui",side_effect=inspect),
                      patch.object(login,"input_field"),patch.object(login,"tap",side_effect=submit),
                      patch.object(login,"foreground",side_effect=lambda _:activity[0])):
                    if scenario in ("hidden","visible"):
                        login.authenticate(None,"demo","private",Mock(),stop,Mock())
                        self.assertEqual(tapped,[before if scenario=="hidden" else after])
                    else:
                        with self.assertRaises(RuntimeError):
                            login.authenticate(None,"demo","private",Mock(),stop,Mock())
                        self.assertEqual(tapped,[])
                self.assertEqual(back,[] if scenario in ("hidden","focus-moved","other-window") else [4])

    def test_dismissed_sdk_reopens_once_then_only_submits_once(self):
        for vanished_before_auth in (False, True):
            with self.subTest(vanished_before_auth=vanished_before_auth):
                sdk, game = login.SDK_FORM, login.GAME + "/.GamePlayerActivity"
                page = {"name":game if vanished_before_auth else sdk}
                account = {"class":"android.widget.EditText","password":"false"}
                secret = {**account, "password":"true"}
                button = {"text":"登录"}
                recover = Mock(side_effect=lambda:page.update(name=sdk))
                def inspect(args):
                    if not vanished_before_auth and not recover.called:
                        page["name"] = game
                        return []
                    return [account,secret,button]
                def fill(args, field, value, is_password):
                    field["text"] = "••••" if is_password else value
                with (patch.object(login,"foreground",side_effect=lambda _: page["name"]),
                      patch.object(login,"ui",side_effect=inspect), patch.object(login,"input_field",side_effect=fill),
                      patch.object(login,"tap",side_effect=lambda *_:page.update(name=game)) as submit):
                    panel, stop = Mock(), Mock()
                    stop.is_set.return_value = False
                    login.authenticate(None,"demo","secret",panel,stop,Mock(),cold_panel=recover,preflight_sdk=vanished_before_auth)
                    panel.assert_not_called()
                    recover.assert_called_once()
                    submit.assert_called_once_with(None,button)

    def test_submitted_login_never_reopens_panel_and_disappearing_sdk_has_one_retry(self):
        sdk, game = login.SDK_FORM, login.GAME+"/.GamePlayerActivity"
        for allow_form in (True, False):
            clock, page = [0], [sdk]
            account = {"class":"android.widget.EditText","text":"demo"}
            secret = {**account,"password":"true"}
            def snapshot(_):
                if allow_form:
                    return [account,secret,{"text":"登录"}]
                page[0] = game
                return []
            def wait(_): clock[0] += 5
            def set_page(name): page[0] = name
            recover, panel = Mock(side_effect=lambda:set_page(sdk)), Mock()
            stop = Mock()
            stop.wait.side_effect = wait
            stop.is_set.return_value = False
            with (patch.object(login,"foreground",side_effect=lambda _:page[0]),
                  patch.object(login,"ui",side_effect=snapshot), patch.object(login.time,"monotonic",side_effect=lambda:clock[0]),
                  patch.object(login,"input_field"), patch.object(login,"tap",side_effect=lambda *_:set_page(game)) as submit):
                if allow_form:
                    login.authenticate(None,"demo","secret",panel,stop,Mock(),cold_panel=recover)
                    recover.assert_not_called()
                    submit.assert_called_once()
                else:
                    with self.assertRaisesRegex(RuntimeError,"未提交密码"):
                        login.authenticate(None,"demo","secret",panel,stop,Mock(),cold_panel=recover)
                    recover.assert_called_once()
                    submit.assert_not_called()
                panel.assert_not_called()

    def test_unreadable_exec_out_retries_in_memory_while_official_sdk_owns_focus(self):
        safe = '<hierarchy><node package="' + login.GAME + '" text="登录其他账号" enabled="true"/></hierarchy>'
        with (patch.object(login,"foreground",return_value=login.SDK_FORM),
              patch.object(login,"adb",side_effect=["",safe]) as adb):
            self.assertIsNotNone(login.named(login.ui(None), "登录其他账号"))
            self.assertEqual(adb.call_args.args[1:],("shell","-tt","uiautomator","dump","/dev/tty"))
        with (patch.object(login,"foreground",return_value="other/.App"),
              patch.object(login,"adb",return_value="") as adb):
            self.assertEqual(login.ui(None), [])
            self.assertEqual(adb.call_count,1)

    def test_safe_timeout_distinguishes_unreadable_page_chooser_and_missing_form(self):
        for nodes, expected, visits in (([], "未读取到",0), ([{"text":"登录其他账号"}],"未出现账号和密码",2),
                                        ([{"text":"请稍候"}], "未识别到密码表单",0)):
            with self.subTest(expected=expected):
                clock = [0]
                stop = Mock()
                stop.is_set.return_value = False
                def wait(_): clock[0] += 3
                stop.wait.side_effect = wait
                with (patch.object(login,"foreground",return_value=login.SDK_FORM), patch.object(login,"ui",return_value=nodes),
                      patch.object(login.time,"monotonic",side_effect=lambda:clock[0]),
                      patch.object(login,"tap") as tap, patch.object(login,"input_field") as fill):
                    report = Mock()
                    with self.assertRaisesRegex(RuntimeError,expected):
                        login.authenticate(None,"test-user","test-pass",Mock(),stop,report)
                    self.assertEqual(tap.call_count,visits)
                    fill.assert_not_called()
                    self.assertNotIn("test-user",str(report.call_args_list))
                    self.assertNotIn("test-pass",str(report.call_args_list))

    def test_security_and_network_prompts_stop_before_submitting(self):
        for label, expected in (("请完成安全验证","安全验证"),("网络连接超时","服务器异常")):
            with (patch.object(login,"foreground",return_value=login.SDK_FORM),
                  patch.object(login,"ui",return_value=[{"text":label},{"text":"登录其他账号"}]),
                  patch.object(login,"tap") as tap):
                with self.assertRaisesRegex(RuntimeError,expected):
                    login.authenticate(None,"demo","demo-secret",Mock(),threading.Event(),Mock())
                tap.assert_not_called()

    @staticmethod
    def checkbox(name, checked):
        return {"resource-id":login.GAME + ":id/" + name, "checkable":"true",
                "class":"android.widget.CheckBox", "checked":checked}

    def test_submit_once_and_wait_for_official_game(self):
        native = f"{login.GAME}/.AccountControllerActivity"
        game = f"{login.GAME}/.GamePlayerActivity"
        account = {"class": "android.widget.EditText", "resource-id": "account"}
        password = {"class": "android.widget.EditText", "resource-id": "password", "password": "true"}
        button = {"text": "登录"}
        credentials = ("test-account", "demo!cred")
        stop = Mock()
        stop.is_set.return_value = False
        panel = Mock()
        state = {"page": game}

        def enter(field, value, is_password):
            self.assertEqual(is_password, field is password)
            field["text"] = "••••••••" if is_password else value

        def sign_in(args, pressed):
            self.assertIs(pressed, button)
            state["page"] = game

        panel.side_effect = lambda: state.update(page=native)
        protocol = self.checkbox("shenlan_indexfragment_checkbox_id", "true")
        eye = self.checkbox("shenlan_customedittext_checkbox_id", "false")
        with (patch.object(login, "foreground", side_effect=lambda args: state["page"]),
              patch.object(login, "ui", return_value=[account, password, button, protocol, eye]),
              patch.object(login, "input_field", side_effect=lambda args, *values: enter(*values)) as fields,
              patch.object(login, "tap", side_effect=sign_in) as clicked):
            notice = Mock()
            login.authenticate(None, *credentials, panel, stop, notice)
            panel.assert_called_once()
            clicked.assert_called_once()
            self.assertEqual(fields.call_count, 2)
            self.assertNotIn(credentials[1], str(notice.call_args_list))

    def test_unchecked_protocol_stops_before_typing_and_submission(self):
        nodes = [{"class":"android.widget.EditText"}, {"class":"android.widget.EditText", "password":"true"},
                 {"text":"登录"}, self.checkbox("shenlan_indexfragment_checkbox_id", "false")]
        with (patch.object(login, "foreground", return_value=f"{login.GAME}/.AccountControllerActivity"),
              patch.object(login, "ui", return_value=nodes),
              patch.object(login, "input_field") as entered, patch.object(login, "tap") as tapped):
            with self.assertRaisesRegex(RuntimeError, "协议尚未勾选"):
                login.authenticate(None, "test", "fake", Mock(), threading.Event(), Mock())
            entered.assert_not_called()
            tapped.assert_not_called()

    def test_only_a_local_grant_can_tick_the_verified_official_password_form(self):
        prefix = login.GAME + ":id/"
        for scenario in ("authorized", "changed-terms", "captcha", "changed-fields", "different-app",
                         "typed-true", "wrong-account", "checkbox-stayed-empty"):
            with self.subTest(scenario=scenario):
                account = {"class":"android.widget.EditText", "resource-id":prefix+"shenlan_edittext_id",
                           "password":"false", "text":""}
                secret = {**account, "password":"true"}
                if scenario == "changed-fields":
                    secret["resource-id"] = prefix+"verificationCode"
                button = {"text":"登录","resource-id":prefix+"loginBtn"}
                consent = self.checkbox("shenlan_indexfragment_checkbox_id","false")
                terms = {"text":login.PROTOCOL_TEXT, "resource-id":prefix+"shenlan_indexfragment_protocoltext_id"}
                if scenario == "changed-terms":
                    terms["text"] += "和《其他条款》"
                page = [account, secret, button, consent, terms, {"text":"验证码登录"}]
                if scenario == "captcha":
                    page.append({"text":"请输入验证码"})
                activity = login.SDK_FORM if scenario != "different-app" else login.SDK_FORM+"Other"
                tapped = []

                def click(args, field):
                    nonlocal activity
                    tapped.append(field)
                    if field is consent and scenario != "checkbox-stayed-empty":
                        consent["checked"] = "true"
                    if field is button:
                        activity = login.GAME + "/.GamePlayerActivity"

                def type_field(args, field, value, secure):
                    field["text"] = "••••" if secure else value
                    if scenario == "wrong-account" and secure:
                        account["text"] = "other"

                with (patch.object(login, "foreground", side_effect=lambda args:activity),
                      patch.object(login, "ui", return_value=page), patch.object(login, "tap", side_effect=click),
                      patch.object(login, "input_field", side_effect=type_field)):
                    inputs = (None, "demo", "demo-secret", Mock(), threading.Event(), Mock())
                    if scenario == "authorized":
                        login.authenticate(*inputs, sdk_consent=True)
                        self.assertEqual(tapped, [consent, button])
                    else:
                        with self.assertRaises(RuntimeError):
                            login.authenticate(*inputs, sdk_consent="true" if scenario == "typed-true" else True)
                        self.assertEqual(tapped, [consent] if scenario == "checkbox-stayed-empty" else [])

    def test_duplicate_account_and_masked_password_are_cleared_before_typing(self):
        for secret, old, value, empty in [(False,"12345678901"*2,"12345678901","请输入手机号码/邮箱"),
                                           (True,"••••","demo!","8–16位密码,包含大/小写字母+数字")]:
            with self.subTest(secret=secret):
                field = {"class":"android.widget.EditText","resource-id":"shared","focused":"true",
                         "password":str(secret).lower(),"text":old}
                with (patch.object(login, "tap"), patch.object(login, "ui", side_effect=[[field],[{**field,"text":empty}]]),
                      patch.object(login, "foreground", return_value=f"{login.GAME}/.AccountControllerActivity"),
                      patch.object(login, "adb") as adb):
                    login.input_field(None, field, value, secret)
                delete_args = adb.call_args_list[0].args
                self.assertEqual(delete_args[:5], (None,"shell","input","keyevent","123"))
                self.assertGreaterEqual(delete_args.count("67"),256 if secret else len(old))
                self.assertIn("input text",adb.call_args_list[1].kwargs["stdin"])

    def test_only_exact_pre_filled_account_skips_retyping(self):
        field = {"class":"android.widget.EditText","focused":"true","text":"12345678901"}
        with (patch.object(login, "tap"), patch.object(login, "ui", return_value=[field]),
              patch.object(login, "foreground", return_value=f"{login.GAME}/.AccountControllerActivity"),
              patch.object(login, "adb") as adb):
            login.input_field(None, field, field["text"], False)
            adb.assert_not_called()
            with self.assertRaisesRegex(RuntimeError, "未成功清空"):
                login.input_field(None, field, "other", False)
            adb.assert_called_once()

    def test_existing_session_rejects_signed_out_sdk(self):
        with patch.object(login, "foreground", return_value=f"{login.GAME}/.AccountControllerActivity"):
            with self.assertRaisesRegex(RuntimeError, "登录页"):
                login.authenticate(None, "", "", Mock(), threading.Event(), Mock())

    def test_secret_input_requires_a_secure_focused_field(self):
        field = {"class": "android.widget.EditText", "focused": "true", "password": "false"}
        with (patch.object(login, "tap"), patch.object(login, "ui", return_value=[field]),
              patch.object(login, "foreground", return_value=f"{login.GAME}/.AccountControllerActivity"),
              patch.object(login, "adb") as adb):
            with self.assertRaisesRegex(RuntimeError, "输入焦点"):
                login.input_field(None, field, "demo-secret", True)
            adb.assert_not_called()


if __name__ == "__main__":
    unittest.main()
