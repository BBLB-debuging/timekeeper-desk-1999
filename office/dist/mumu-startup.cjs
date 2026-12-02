"use strict";
const { execFile } = require("node:child_process");
const { join } = require("node:path");

// Browser input can only select a named action. Paths refer to the running
// companion and its configured emulator, never to values from an HTTP body.
function manageStartup(mode, { root, adb, address }, run = execFile) {
  if (!["Status", "Install", "Remove"].includes(mode)) throw new Error("未知的自启操作。");
  if (process.platform !== "win32") throw new Error("登录自启适用于 Windows。");
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", join(__dirname, "mumu-autostart.ps1"), "-Mode", mode, "-Json"];
  if (mode === "Install") args.push("-M9A",root,"-Adb",adb,"-Address",address);
  return new Promise((resolve, reject) => {
    run(shell,args,{windowsHide:true,timeout:45000,encoding:"utf8",maxBuffer:65536},(error,out) => {
      let data;
      try { data = JSON.parse(String(out).replace(/^\uFEFF/, "").trim()); } catch {}
      if (error || data?.ok !== true || typeof data.enabled !== "boolean") {
        reject(new Error(typeof data?.message === "string" ? data.message.slice(0,360) : "无法读取 Windows 自启设置。请稍后再试。"));
        return;
      }
      resolve({enabled:data.enabled,message:String(data.message || "").slice(0,360)});
    });
  });
}
module.exports = { manageStartup };
