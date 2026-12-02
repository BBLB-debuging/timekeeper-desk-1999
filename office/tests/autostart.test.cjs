const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dist = path.resolve(__dirname, "../dist");
const script = path.join(dist, "mumu-autostart.ps1");
const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");

test("the standalone launcher discovers saved paths and manages only the current user's logon task", {
  skip: process.platform !== "win32",
}, t => {
  let node = process.execPath;
  if (/\\WindowsApps\\OpenAI\.Codex|\\\.codex\\/i.test(node)) {
    node = process.env.TIMEKEEPER_Node || "";
    if (!fs.existsSync(node)) return t.skip("standalone Node is not available on this host");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "Timekeeper test "));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const m9a = path.join(temp, "M9A");
  for (const file of ["python/python.exe","interface.json","agent/main.py","tasks/Combat.json","resource/base/pipeline/combat.json"]) {
    const target = path.join(m9a, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
  }
  const adb = path.join(temp, "adb.exe");
  fs.writeFileSync(adb, "");
  const settings = path.join(temp, "TimekeeperOffice", "runtime-v1.json");
  fs.mkdirSync(path.dirname(settings));
  const paths = { Node: node, M9A: m9a, Adb: adb, Address: "127.0.0.1:16512" };
  fs.writeFileSync(settings, JSON.stringify(paths));

  // Intercept Task Scheduler COM. No Windows logon task is created or removed.
  const harness = path.join(temp, "test.ps1");
  fs.writeFileSync(harness, `
$obj = [pscustomobject]@{}
$task = [pscustomobject]@{Principal=@{};Settings=@{};RegistrationInfo=@{};Actions=$obj;Triggers=$obj}
$obj | Add-Member ScriptMethod Create { param($kind) $v=@{}; if ($kind -eq 0) { $task | Add-Member NoteProperty action $v } else { $task | Add-Member NoteProperty trigger $v }; return $v }
$folder = [pscustomobject]@{}
$folder | Add-Member ScriptMethod GetTask { if (Test-Path -LiteralPath $env:TK_TASK) { return @{Enabled=$true} }; throw [IO.FileNotFoundException]::new() }
$folder | Add-Member ScriptMethod RegisterTaskDefinition { param($name,$definition,$flags,$sid,$pass,$logon,$security)
  $snapshot = @{name=$name; definition=$definition; sid=$sid; logon=$logon}
  [IO.File]::WriteAllText($env:TK_TASK,($snapshot | ConvertTo-Json -Depth 6))
}
$folder | Add-Member ScriptMethod DeleteTask { param($name,$flags); [IO.File]::Delete($env:TK_TASK) }
$service = [pscustomobject]@{}
$service | Add-Member ScriptMethod Connect {}
$service | Add-Member ScriptMethod GetFolder { return $folder }
$service | Add-Member ScriptMethod NewTask { return $task }
function New-Object { if ($args[0] -eq '-ComObject') { return $service }; Microsoft.PowerShell.Utility\\New-Object @args }
& $env:TK_SCRIPT -Mode $env:TK_MODE -Json
exit $LASTEXITCODE
`);
  const taskFile = path.join(temp, "mock-task.json");
  const run = mode => JSON.parse(execFileSync(powershell, ["-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",harness], {
    env: { ...process.env, LOCALAPPDATA: temp, TK_MODE: mode, TK_TASK: taskFile, TK_SCRIPT: script },
    encoding: "utf8", windowsHide: true,
  }).trim());
  assert.equal(run("Status").enabled, false);
  assert.deepEqual(run("Discover").paths, paths);
  assert.equal(run("Install").enabled, true);
  const record = JSON.parse(fs.readFileSync(taskFile, "utf8"));
  assert.match(record.name, /^TimekeeperOffice-MuMu-S-1-/);
  assert.equal(record.definition.Principal.UserId, record.sid);
  assert.equal(record.definition.trigger.UserId, record.sid);
  assert.equal(record.definition.action.Path, node);
  assert.equal(record.definition.action.Arguments, [path.join(dist, "mumu-runner.cjs"), m9a, adb, paths.Address].map(p => '"' + p + '"').join(" "));
  assert.equal(record.definition.Settings.ExecutionTimeLimit, "PT0S");
  assert.equal(run("Status").enabled, true);
  assert.equal(run("Remove").enabled, false);
  assert.equal(run("Remove").enabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), paths);
});
