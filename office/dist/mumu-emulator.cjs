"use strict";

const {execFile} = require("node:child_process");
const fs = require("node:fs/promises");
const net = require("node:net");
const {basename, dirname, isAbsolute, join} = require("node:path");
const {promisify} = require("node:util");
const execute = promisify(execFile);

class InstanceConflict extends Error {}

async function run(file, args, options = {}) {
  const {stdout} = await execute(file, args, {shell:false, windowsHide:true, timeout:7000, ...options});
  return stdout.trim();
}

async function officialManager(manager) {
  const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "Import-Module ($PSHOME + '\\Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); " +
    "$s=Get-AuthenticodeSignature -LiteralPath $env:TIMEKEEPER_MUMU_MANAGER; " +
    "if ($s.Status -eq 'Valid') { $s.SignerCertificate.Subject }";
  const subject = await run(shell, ["-NoProfile","-NonInteractive","-Command",script],
    {env:{...process.env,TIMEKEEPER_MUMU_MANAGER:manager}, timeout:12000});
  return /(?:^|,\s*)O="NetEase \(Hangzhou\) Network Co\., Ltd"(?:,|$)/i.test(subject);
}

function portInUse(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({host:"127.0.0.1",port});
    const finish = used => { socket.destroy(); resolve(used); };
    socket.once("connect", () => finish(true));
    // A timeout or permission failure leaves ownership unknown.
    socket.once("error", error => finish(error.code !== "ECONNREFUSED"));
    socket.setTimeout(1000, () => finish(true));
  });
}

async function instanceForPort(root, port) {
  const vms = join(root,"vms");
  const rows = [];
  for (const entry of await fs.readdir(vms,{withFileTypes:true})) {
    const match = /-(0|[1-9]\d{0,5})$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const dir = join(vms,entry.name);
    const cfg = JSON.parse(await fs.readFile(join(dir,"configs","vm_config.json"),"utf8"));
    const xml = await fs.readFile(join(dir,entry.name+".nemu"),"utf8");
    const rule = [...xml.matchAll(/<Forwarding\b([^>]+)>/g)]
      .map(hit => Object.fromEntries([...hit[1].matchAll(/([a-z]+)="([^"]*)"/gi)].map(attr => [attr[1],attr[2]])))
      .filter(r => r.name === "ADB_PORT");
    const configured = String(cfg.vm?.nat?.port_forward?.adb?.host_port);
    if (configured !== String(port) && !rule.some(r => r.hostport === String(port))) continue;
    if (!rule.length || configured === "undefined")
      throw new SyntaxError("MuMu 正在写入实例的端口配置。");
    if (rule.length !== 1 || configured !== String(port) || rule[0].hostport !== configured ||
        rule[0].hostip !== "127.0.0.1" || rule[0].guestport !== "5555" || rule[0].proto !== "1") return null;
    rows.push(match[1]);
  }
  return rows.length === 1 ? rows[0] : null;
}

async function configuredInstance(adb, address, signed) {
  const match = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(address);
  if (!match || +match[1] > 65535 || !isAbsolute(adb) || basename(adb).toLowerCase() !== "adb.exe") {
    throw new Error("当前连接配置无法定位本机 MuMu。");
  }
  const shell = dirname(await fs.realpath(adb));
  if (basename(shell).toLowerCase() !== "shell") throw new Error("ADB 未位于支持的 MuMu 安装目录。");
  const manager = join(shell,"MuMuManager.exe");
  const port = Number(match[1]);
  const index = await instanceForPort(dirname(shell),port);
  if (index === null) throw new Error("未在实例配置中找到唯一且匹配的 ADB 转发。");
  if (!await signed(manager)) throw new Error("未能核实 MuMu 官方管理器的签名。");
  return {manager,index,port};
}

async function readInstance({manager,index,port}, command, booting = false) {
  let info;
  try { info = JSON.parse(await command(manager,["info","-v",index])); }
  catch (error) { if (booting) return null; throw error; }
  if (booting) {
    // During cold boot the manager can briefly lose its IPC channel, or
    // report zero/empty forwarding data before Android brings up adbd.
    if (!info || typeof info !== "object") return null;
    if (info.index != null && info.index !== "" && String(info.index) !== index)
      throw new InstanceConflict("管理器返回的实例编号与本次启动请求不一致。");
    // MuMu's Windows player and Android start separately. Forwarding values
    // in the Windows-only interval are not an Android connection record.
    // Do not send even an adb connect until Android has finished starting.
    if (info.is_process_started !== true || info.is_android_started !== true) return null;
    if ((Number(info.adb_port) > 0 && Number(info.adb_port) !== port) ||
        (info.adb_host_ip && !["0.0.0.0","127.0.0.1"].includes(info.adb_host_ip)))
      throw new InstanceConflict("Android 已启动，但管理器返回的 ADB 地址与配置不一致。");
    if (String(info.index) !== index || info.error_code !== 0 || Number(info.adb_port) !== port ||
        info.adb_host_ip !== "127.0.0.1") return null;
  }
  // A user can submit while MuMu is already starting outside this service.
  // Its forwarding address is provisional until Android comes up. Only the
  // identified instance can establish this read-only boot wait.
  if (!booting && String(info?.index) === index && info.error_code === 0 &&
      info.is_process_started === true && info.is_android_started === false) return info;
  if (String(info.index) !== index || info.error_code !== 0 ||
      (info.adb_port != null && Number(info.adb_port) !== port) ||
      (info.adb_host_ip != null && info.adb_host_ip !== "127.0.0.1")) {
    throw new Error("管理器返回的实例与配置不一致。");
  }
  return info;
}

function createEmulatorLauncher({adb,address}, {command = run, signed = officialManager, occupied = portInUse, clock = Date.now} = {}) {
  let inFlight, pending;
  const manual = reason => ({state:"manual",message:reason + " 请在 MuMu 多开器手动开启 ADB 地址为 " + address + " 的实例。"});
  async function start() {
    if (pending && clock() >= pending.until) {
      const reason = pending.lastProbe || "未收到 Android 和 ADB 同时就绪的回执";
      pending = null;
      return manual("等待 MuMu 启动超时：" + reason + "。");
    }
    try {
      const target = await configuredInstance(adb,address,signed);
      const {manager,index,port} = target;
      if (pending && (pending.manager !== manager || pending.index !== index || pending.port !== port))
        return manual("启动中的 MuMu 实例映射已变化。");
      const instance = Number(index);
      const stillStarting = {state:"starting",instance,message:"MuMu 实例 " + index + " 正在启动，请稍后检查连接。"};
      const info = await readInstance(target,command,Boolean(pending));
      if (!info) return stillStarting;
      if (info.is_process_started === true) {
        if (info.is_android_started !== true) {
          if (!pending) pending = {...target,until:clock()+150000};
          return stillStarting;
        }
        if (pending && info.player_state && info.player_state !== "start_finished") return stillStarting;
        if (Number(info.adb_port) !== port || info.adb_host_ip !== "127.0.0.1")
          return {state:"manual",instance,message:"MuMu 已开启，请在多开器核对实例 " + index + " 的 ADB 地址。"};
        const check = () => command(adb,["-s",address,"get-state"]).catch(() => "");
        if (await check() !== "device") {
          await command(adb,["connect",address]).catch(() => "");
          if (await check() !== "device") return pending ? stillStarting : {state:"manual",instance,message:"MuMu 已开启，请在实例 " + index +
            " 设置中检查 ADB，随后点「检查连接」。"};
        }
        pending = null;
        return {state:"online",instance,message:"MuMu 实例 " + index + " 已连接。"};
      }
      if (pending) return stillStarting;
      if (info.is_process_started !== false || info.is_android_started !== false || Number(info.pid) > 0 ||
          Number(info.headless_pid) > 0 || (info.player_state && info.player_state !== "stopped")) {
        return manual("管理器未确认实例已停止。");
      }
      if (await occupied(port)) return manual("目标 ADB 端口已被占用或状态未知。");
      pending = {...target,until:clock()+150000};
      try {
        const output = await command(manager,["control","-v",index,"launch"]);
        if (output) {
          const reply = JSON.parse(output);
          if (reply.errcode || reply.error_code || reply.errmsg || reply.err_msg) return manual("管理器未确认启动请求。");
        }
      } catch {
        // The request can succeed while the command's IPC reply is lost.
        // Leave the claim in place and probe this instance on the next poll.
        return stillStarting;
      }
      return {state:"starting",instance,message:"已请求启动 MuMu 实例 " + index + "，请稍后检查连接。"};
    } catch (error) {
      if (error instanceof InstanceConflict) return manual(error.message);
      // The simulator rewrites its VM mapping while booting. Files can be
      // temporarily absent, locked, incomplete, or disagree with each other.
      // Any unverified probe after launch is read-only until we can once again
      // verify the signed manager, mapping, exact instance, and online ADB.
      if (pending) {
        pending.lastProbe = "暂时无法完整核对实例配置或管理器签名";
        return {state:"starting",instance:Number(pending.index),message:"等待 MuMu 完成实例配置和管理器初始化。"};
      }
      return manual("未能核实 MuMu 配置或管理器执行结果。");
    }
  }
  return () => {
    if (!inFlight) inFlight = start().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}

function createEmulatorCloser({adb,address}, {
  command = run, signed = officialManager, occupied = portInUse,
  wait = milliseconds => new Promise(resolve => setTimeout(resolve,milliseconds)),
} = {}) {
  let inFlight, requestedProcess;
  async function close() {
    let target;
    try { target = await configuredInstance(adb,address,signed); }
    catch { return {state:"manual",message:"未能核实 MuMu 官方管理器与配置实例，无法关闭。"}; }
    const {manager,index,port} = target, instance = Number(index);
    const manual = message => ({state:"manual",instance,message});
    const stopped = async info => info.is_process_started === false && info.is_android_started === false &&
      (info.pid == null || Number(info.pid) <= 0) && (info.headless_pid == null || Number(info.headless_pid) <= 0) &&
      !await occupied(port);
    const confirmed = () => {
      requestedProcess = undefined;
      return {state:"stopped",instance,message:"MuMu 实例 " + index + " 已关闭，已核对进程状态和 ADB 端口。"};
    };
    try {
      const info = await readInstance(target,command);
      if (await stopped(info)) return confirmed();
      if (info.is_process_started !== true || info.is_android_started !== true || Number(info.adb_port) !== port ||
          info.adb_host_ip !== "127.0.0.1" || !Number.isSafeInteger(info.pid) || info.pid < 1 ||
          info.player_state !== "start_finished") {
        return manual("未能确认 MuMu 实例 " + index + " 正常运行，已保留现场。");
      }
      const key = index + "/" + info.pid;
      let requestFailed = false;
      if (requestedProcess !== key) {
        requestedProcess = key;
        // Even if the manager disconnects while shutting down, poll its independent state.
        try {
          const output = await command(manager,["control","-v",index,"shutdown"]);
          if (output) {
            const reply = JSON.parse(output);
            requestFailed = Boolean(reply.errcode || reply.error_code || reply.errmsg || reply.err_msg);
          }
        } catch { requestFailed = true; }
      }
      const deadline = Date.now() + 45000;
      for (let attempt=0; attempt<30 && Date.now() < deadline; attempt++) {
        const current = await readInstance(target,command).catch(() => null);
        if (current && await stopped(current)) return confirmed();
        if (current && Number(current.pid) > 0 && current.pid !== info.pid) {
          return manual("MuMu 实例 " + index + " 的进程已变更，无法确认本次关闭。");
        }
        if (attempt < 29) await wait(1500);
      }
      if (requestFailed) return manual("管理器未确认关闭请求，且未检测到 MuMu 实例 " + index + " 退出。");
      return manual("等待 MuMu 实例 " + index + " 关闭超时，请核对多开器中的实例状态。");
    } catch {
      return manual("未能从管理器核实 MuMu 实例 " + index + " 的关停状态。");
    }
  }
  return () => {
    if (!inFlight) inFlight = close().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}

module.exports = {createEmulatorLauncher,createEmulatorCloser};

if (require.main === module) {
  const [action,adb,address] = process.argv.slice(2);
  if (action !== "--close-after-order" || process.argv.length !== 5 || !adb || !address) {
    console.log(JSON.stringify({state:"manual",message:"关闭 MuMu 的调用参数无效。"}));
    process.exitCode = 2;
  } else {
    createEmulatorCloser({adb,address})().then(result => {
      console.log(JSON.stringify(result));
    }).catch(() => {
      console.log(JSON.stringify({state:"manual",message:"关闭 MuMu 时未能核实执行结果。"}));
    });
  }
}
